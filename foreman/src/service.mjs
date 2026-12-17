// 常驻服务：HTTP 单通道（RPC + 控制台）；按 pollSeconds 轮询载体状态，跑完才异步通知。
// 写账本一律 new Book(cfg.stateFile) 现读现写，不长期持有（run 也在写同一个 state.json）。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { execFile } from "node:child_process"
import { nowIso, sleep, inWorkHours } from "./util.mjs"
import { Book } from "./book.mjs"
import { createChatStreamSource } from "./chatstream.mjs"
import { orchestratorInfo, orchestratorTarget, sessionFlowEnabled, openWorkSession } from "./sessionflow.mjs"
import { enqueueTaskUpdate, deliverTaskUpdate, enqueueWatchExit, deliverWatchExit, finishDeliveryGuard, finalReplyUnborn, turnFailedShape, TURN_FAILED_RESUME_TEXT, turnFailedMissing, sweepDeliveryAlerts } from "./taskevents.mjs"
import { WorkflowEngine } from "./workflow/engine.mjs"
import { makeSessionAdapter } from "./workflow/adapters/session.mjs"
import { createChatWorkflow } from "./workflow/chat.mjs"
import { MailDriver } from "./mail.mjs"
import { routerOnce } from "./core/router.mjs"
import { ConsoleStore } from "./console.mjs"
import { InboxStore, AgentWorker, ScheduleRunner } from "./core/inbox.mjs"
import { OutboxStore, OutboxDispatcher } from "./core/outbox.mjs"
import { enqueueOutbound } from "./outbound.mjs"
import { LarkDriver } from "./lark.mjs"
import { listSchedules, applySchedules, createAgentSchedule, firstRunAt, customAgentSchedules, hydrateSchedules, scheduleDefinitions, saveScheduleSettings, ensureScheduleFiles, applyScheduleFileOverrides } from "./core/schedules.mjs"
import { DEFAULTS, agentScheduleCwd, normalizeFeishuSection, normalizeProducts, normalizeWeChatSection, persistAgent } from "./config.mjs"
import { normalizeEventEnvelope } from "./core/schedule-events.mjs"
import { runConfiguredScript } from "./core/executors.mjs"
import { startConsoleHttp } from "./consolehttp.mjs"
import { fileURLToPath } from "node:url"
import { pingOnce, readPortFile, connectHost } from "./svclient.mjs"

export const MAX_FRAME_BYTES = 1 << 20

// ---- 帧编解码 ----

export function encodeFrame(obj) {
  return JSON.stringify(obj) + "\n"
}

// decodeFrame：空行/非法 JSON 抛错，message 里带截断原文便于排障。
export function decodeFrame(line) {
  const s = String(line ?? "")
  if (!s.trim()) {
    const e = new Error(`空帧：${JSON.stringify(s.slice(-200))}`)
    e.code = "empty"
    throw e
  }
  try {
    return JSON.parse(s)
  } catch (e) {
    const err = new Error(`坏 JSON：${e.message} :: ${s.slice(-200)}`)
    err.code = "bad_json"
    throw err
  }
}

// ---- 监听判定（纯函数）----

// 指纹：chars|head|tail 的 sha1 前 12 位；缺字段按空串。
export function fingerprintOf(status = {}) {
  const chars = String(status?.chars ?? "")
  const head = String(status?.head ?? "")
  const tail = String(status?.tail ?? "")
  return crypto.createHash("sha1").update(`${chars}|${head}|${tail}`).digest("hex").slice(0, 12)
}

// phaseOf：streaming 真=running；finished 真=finished（但载体标 error 的轮次算 failed——
// Turn failed 不许装成正常收工，路由要能一眼看出这一轮失败了并决定续跑）；都假但有字有 status 串=settled；其余（含还没开始）=pending。
export function phaseOf(status) {
  if (!status || typeof status !== "object") return "unknown"
  if (status.streaming) return "running"
  if (String(status.status ?? "") === "error") return "failed"
  if (status.finished) return "finished"
  const chars = Number(status.chars ?? 0)
  const st = String(status.status ?? "")
  if (chars > 0 && st) return "settled"
  return "pending"
}

// judgePoll：跑完（含 Turn failed——失败也要让编排知道）+ 指纹相对上次已处理的指纹变化，
// 才走一次 notify 节点。传了 maxAttempts 时，同一指纹发失败（账本里记了 attempts）允许再重试，
// 用完次数就停；不传则保持老口径（同指纹一律不发）。
export function judgePoll(prev, status, { maxAttempts = Infinity } = {}) {
  const phase = phaseOf(status)
  const fingerprint = status && Object.keys(status).length ? fingerprintOf(status) : ""
  const prevFp = prev?.fingerprint ?? ""
  const attempts = Number(prev?.attempts ?? 0)
  const sameFp = fingerprint !== "" && fingerprint === prevFp
  const retryLeft = attempts > 0 && attempts < Number(maxAttempts)
  const shouldNotify =
    (phase === "finished" || phase === "settled" || phase === "failed") &&
    fingerprint !== "" &&
    (!sameFp || retryLeft)
  return { phase, fingerprint, shouldNotify }
}

// ---- 监听对象集合 ----

// book.watch 显式条目 ∪ sessions 里 convId 非空且 notify !== false 的条目；target 去重，显式优先。
export function watchersFor(book, _cfg) {
  const map = new Map()
  for (const w of book?.watch ?? []) {
    if (!w?.target) continue
    map.set(String(w.target), { ...w, source: "watch" })
  }
  for (const [name, s] of Object.entries(book?.sessions ?? {})) {
    const target = String(s?.convId ?? "").trim()
    if (!target || s?.notify === false) continue
    if (map.has(target)) continue
    map.set(target, {
      target,
      name,
      issueKey: null,
      repo: "",
      number: s?.issue ?? null,
      notifyTo: "",
      source: "session",
    })
  }
  return [...map.values()]
}

// ---- 通知口径 ----

// notifyMaxAttempts：同一指纹最多发几次（默认 2：首发 + 一次补偿重试）。
export function notifyMaxAttempts(cfg) {
  const n = Number(cfg?.notify?.maxAttempts ?? cfg?.maxNotifyAttempts ?? 2)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2
}

// turnFailedAutoResumeMax：收工形态是 Turn failed 时自动 steer 续跑的次数上限（防循环，默认 1）。
// notify.turnFailedAutoResume=false 或上限 0 关闭：不自动续跑，中断形态直接按「需人工介入」投递。
export function turnFailedAutoResumeMax(cfg) {
  if (cfg?.notify?.turnFailedAutoResume === false) return 0
  const n = Number(cfg?.notify?.turnFailedAutoResumeMax ?? 1)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1
}

// turnFailedResumeGraceMs：自动 steer 后的宽限窗（默认 90 秒）。侧边栏翻 running 有延迟，
// 窗口内读到的还是上一轮的中断文案——不能据此判「续跑仍失败」，否则刚续跑就被误报需人工介入。
// 窗口内只等（不 park，防续跑轮在两个 poll 之间跑完同形态收尾被吞）；0 关闭宽限。
export function turnFailedResumeGraceMs(cfg) {
  const n = Number(cfg?.notify?.turnFailedResumeGraceSeconds ?? 90)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) * 1000 : 90000
}

// ---- 投递口径（每次新建会话）----

export async function confirmChatDelivered(ctx, events, sinceMs, { timeoutMs = 30000, maxWaitMs = 600000, runningFn = null, pollMs = 2000, stream = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const need = (Array.isArray(events) ? events : [events])
    .map((e) => String(e?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 80))
    .filter(Boolean)
  if (!need.length) return
  const src = stream ?? createChatStreamSource({ ctx, log: ctx.log ?? (() => {}) })
  const startedAt = Date.now()
  let deadline = startedAt + timeoutMs
  let lastErr = "转录里尚未出现"
  while (Date.now() < deadline) {
    await sleep(pollMs)
    try {
      // 直读抛错（db locked 等）回落账本，与泵的优先级口径一致
      const t = await src.transcript("", sinceMs).catch(() => null)
      let blob = ""
      if (t?.ok && t.carrier === "zcode") {
        const texts = new Map()
        for (const r of t.rows) if (r.kind === "message" && r.role === "user") texts.set(String(r.id), "")
        for (const p of t.rows) {
          if (p.kind !== "part" || p.type !== "text") continue
          const m = texts.get(String(p.messageId))
          if (m !== undefined) texts.set(String(p.messageId), m ? `${m}\n${String(p.text ?? "")}` : String(p.text ?? ""))
        }
        blob = [...texts.values()].map((x) => String(x).replace(/\s+/g, " ").trim()).join("\n")
      } else {
        const base = await ctx.chat.messagesBase()
        blob = (base?.messages ?? []).map((m) => String(m.text ?? "").replace(/\s+/g, " ").trim()).join("\n")
      }
      if (need.every((n) => blob.includes(n))) return
      lastErr = "转录里尚未出现"
    } catch (e) {
      lastErr = String(e?.message ?? e)
    }
    // 会话还在跑：消息多半在队列里等 turn 收工，再给一个完整窗口；从进程起步算硬上限，防无限顺延。
    if (typeof runningFn === "function" && Date.now() < startedAt + maxWaitMs) {
      try {
        if (await runningFn()) deadline = Math.min(Date.now() + timeoutMs, startedAt + maxWaitMs)
      } catch {}
    }
  }
  throw new Error(`投递确认失败（${Math.round((Date.now() - startedAt) / 1000)}s 内${lastErr}）：事件回 Inbox 重试`)
}

// router 会话是否在跑（读载体 runningMap；读不到按没在跑算，确认窗口退回固定短窗）。
function routerRunningFn(ctx) {
  return async () => {
    const target = String(new Book(ctx.cfg.stateFile).data?.router?.convId ?? "").trim()
    if (!target || typeof ctx.session?.runningMap !== "function") return false
    const map = await ctx.session.runningMap()
    return Boolean(map?.[target]?.running)
  }
}

// deliverNewSession：把核对完的结论/PR 交给一条新会话。
// 两条通道各投各的：派单会话（续跑/接单）与合并会话（合 PR）用不同提示词、不同命名。
// 记账留痕但 notify:false——它们是编排者，不是被监听的执行会话，纳入监听会自己通知自己。
export function conversationTail(messages, maxChars = 12000) {
  const rows = (Array.isArray(messages) ? messages : [])
    .map((m) => {
      const text = String(m?.text ?? "").trim()
      if (!text) return ""
      const role = String(m?.role ?? m?.from ?? "").trim()
      const name = role === "user" || role === "human" ? "用户"
        : role === "assistant" || role === "bot" || role === "ai" ? "执行会话"
        : role || "消息"
      return `${name}：\n${text}`
    })
    .filter(Boolean)
  const text = rows.join("\n\n")
  if (text.length <= maxChars) return text
  return `……（仅保留最后 ${maxChars} 字）\n${text.slice(-maxChars)}`
}

// 结论正文：编排会话读这一条就知道哪张单、什么结果、PR 与工作区。
// 老的 notify 与新会话中心的 steer 共用同一段文案，不再维护两份。
// ---- 服务进程 ----

// 监听参数一律从配置来：这里只提供 DEFAULTS 里的默认值，不再写死字面量。
export function servicePaths(cfg) {
  const http = cfg.service?.http ?? DEFAULTS.service.http
  return {
    pidFile: cfg.service.pidFile,
    logFile: cfg.service.logFile,
    portFile: http.portFile ?? `${path.dirname(cfg.service.pidFile)}/service.port`,
    port: Number(http.port ?? DEFAULTS.service.http.port),
    host: http.host || DEFAULTS.service.http.host,
    tokenFile: http.tokenFile ?? `${path.dirname(cfg.service.pidFile)}/console.token`,
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

/** 只要监听地址不是回环，外部来源就必须带 token；回环监听不生成 token。 */
function consoleTokenFor(paths) {
  if (LOOPBACK_HOSTS.has(String(paths.host ?? "").trim())) return ""
  fs.mkdirSync(path.dirname(paths.tokenFile), { recursive: true })
  try {
    const raw = fs.readFileSync(paths.tokenFile, "utf8").trim()
    if (raw) return raw
  } catch {}
  const token = crypto.randomBytes(24).toString("hex")
  fs.writeFileSync(paths.tokenFile, `${token}\n`, { mode: 0o600 })
  return token
}

/** 监听所有网卡时，把本机各网卡的入口列出来（tailscale 的 100.x 也在其中）。 */
function consoleLanUrls(host, port) {
  if (LOOPBACK_HOSTS.has(String(host ?? "").trim())) return []
  const urls = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== "IPv4" || item.internal) continue
      urls.push(`http://${item.address}:${port}/`)
    }
  }
  return urls
}

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    return pkg.version ?? "0.0.0"
  } catch {
    return "0.0.0"
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// 读 pidfile；pid 活就返回记录，否则 null。
export function singleInstanceGuard(pidFile) {
  try {
    const d = JSON.parse(fs.readFileSync(pidFile, "utf8"))
    if (d?.pid && isAlive(d.pid)) return d
  } catch {}
  return null
}

// 自动接单巡检一轮：在工作时间窗内自己捞一轮单（等价 foreman run，但不带 once，每个仓库都看）。
// 只派活、不等结果；结果仍由 pollOnce 轮询后投递。默认关（pickup.auto !== true 不动作）。
// force 是页面上的「立即执行」：只跳过「没开」「不在工作时间」两道闸，
// 容量 / busy / 锁 / 节点暂停这些保护照旧，避免重复派单。
async function killStaleServeInstance(paths, log) {
  let pid = 0
  try {
    pid = Number(JSON.parse(fs.readFileSync(paths.pidFile, "utf8"))?.pid ?? 0)
  } catch {}
  if (!pid || pid === process.pid) return false
  let cmdline = ""
  try {
    cmdline = await new Promise((resolve, reject) => {
      execFile("ps", ["-p", String(pid), "-o", "command="], { timeout: 3000 }, (e, stdout) => (e ? reject(e) : resolve(String(stdout ?? "").trim())))
    })
  } catch {
    return false
  }
  if (!/foreman(\.mjs)?[^\n]*serve/.test(cmdline)) return false
  log(`端口 ${paths.port} 被上一代本服务占着（pid=${pid}，疑似僵死）：SIGKILL 后重试`)
  try { process.kill(pid, "SIGKILL") } catch {}
  for (let i = 0; i < 20; i++) {
    await sleep(250)
    try { process.kill(pid, 0) } catch { return true }
  }
  return false
}

// 派单请求：账本记 handed（占槽，容量纪律照旧），事件投 router，由它作为唯一编排者接手。
// 不建任何编排/工作会话——router 消费事件后在会话内用内部 sub agent 完成编码与审查。
// chat.message 的 Worker 处理器（导出供测试）：写进 router 队列即投递成功（方案 B）；
// 转录确认是后台看门狗——不阻塞事件完成，也不堵 Worker 队列（之前 await 它会把事件挂在
// processing 最长 10 分钟：router 在跑时确认窗顺延，期间界面一直「投递中」）。
export function createChatMessageHandler(ctx, { confirm = confirmChatDelivered } = {}) {
  return (batch) => {
    const events = Array.isArray(batch) ? batch : [batch]
    try {
      ctx.feishu?.markProcessing?.(events)
    } catch {}
    try {
      ctx.wechat?.markProcessing?.(events)
    } catch {}
    const since = Date.now() - 2000
    const clearProcessing = () => {
      try {
        ctx.feishu?.clearProcessing?.()
      } catch {}
      try {
        ctx.wechat?.clearProcessing?.()
      } catch {}
    }
    return ctx.chat
      .deliver(events)
      .then((result) => {
        // 看门狗后台跑：超时只告警留痕，事件已完成、不触发重试（重试重新注入=重复投递）。
        let watchdog
        try {
          watchdog = confirm(ctx, events, since, { runningFn: routerRunningFn(ctx) })
        } catch (e) {
          watchdog = Promise.reject(e)
        }
        Promise.resolve(watchdog)
          .catch((e) => {
            const texts = events.map((ev) => String(ev?.text ?? "").slice(0, 40)).join(" | ")
            ctx.log?.(`[看门狗] chat.message 注入 router 队列后未上转录（疑似被吞，请人工核对 router 会话）：${texts} —— ${e.message}`)
            ctx.consoleStore?.event({ kind: "chat_confirm_timeout", detail: texts })
          })
          .finally(clearProcessing)
        return result
      })
      .catch((e) => {
        // 只有 steer 本身失败（pane 死 / agent_gone / router 不存在）才算投递失败，事件回 Inbox 重试。
        clearProcessing()
        throw e
      })
  }
}

export async function startServer({ cfg, book: _book, driver, log = () => {}, mail = null }) {
  const paths = servicePaths(cfg)
  fs.mkdirSync(path.dirname(paths.pidFile), { recursive: true })
  fs.mkdirSync(path.dirname(paths.logFile), { recursive: true })
  fs.mkdirSync(path.dirname(paths.portFile), { recursive: true })

  // 单实例：端口文件里的端口 ping 得通，说明已经有一个在跑。
  const existing = readPortFile(paths.portFile)
  if (existing) {
    try {
      await pingOnce({ host: connectHost(paths.host), port: existing }, 250)
      throw Object.assign(new Error(`服务已在运行（端口 ${existing}）`), { code: "already-running" })
    } catch (e) {
      if (e.code === "already-running") throw e
    }
  }

  const state = {
    pid: process.pid,
    version: readVersion(),
    startedAt: nowIso(),
    pollSeconds: cfg.pollSeconds,
    watchers: new Map(), // target -> watcher 运行时记录
    lastPollAt: null,
    lastPollResult: null,
    pollCount: 0,
    notifiedCount: 0,
    dwsErrors: 0,
    polling: false,
    interval: null,
    server: null,
    closed: false,
    // router agent 巡检运行时（持久会话与成功投递时间在 Book.router）
    router: { lastAt: null, count: 0, lastResult: null, running: false, nextAt: "" },
    routerInterval: null,
    // 自定义 Agent 定时任务运行时：id -> { lastAt, count, lastResult, running, nextAt }
    agentSchedules: {},
  }

  // 初始把 book 里的监听灌进内存。
  {
    const b = new Book(cfg.stateFile)
    for (const w of watchersFor(b, cfg)) state.watchers.set(String(w.target), { ...w })
  }

  // 通用 workflow：生命周期 + 适配器。ctx.session 现在是**适配器**（旧调用面保留）。
  // agent 相关的一切（单实例护栏、读状态、归档）都收在适配器里：dws = 豆包，zcode = ZCode CLI，noop = 不碰任何前端。
  const engine = new WorkflowEngine({
    cfg,
    session: makeSessionAdapter(cfg, { driver, log }),
    log,
  })
  const ctx = { state, cfg, session: engine.session, engine, log, close: null, httpUrl: "", consoleStore: null }
  // zcode 载体启动对账：上一进程留下的 running 会话重新挂观察（详见 ZcodeHerdrDriver.reconcileOrphans）。
  if (typeof ctx.session?.driver?.reconcileOrphans === "function") {
    ctx.session.driver.reconcileOrphans().catch((e) => log(`zcode 孤儿对账失败：${e.message}`))
  }
  // 执行载体查看/热切换（控制台 UI 用）：写回配置文件 + 当场换 session 适配器，不用重启服务。
  // 适配器有三个引用处要一起换：engine.session、lifecycle.adapters.session、ctx.session（其余消费方
  // 都在调用时现读 ctx.session，不存在闭包捕获）。旧载体还有在跑的会话时默认拒绝——切走后旧会话
  // 不再被监控（watch 会报 gone）；确认要弃就带 force。
  ctx.getAgent = () => ({
    agent: String(cfg.agent ?? "noop").trim().toLowerCase(),
    allowed: ["noop", "dws", "zcode"],
  })
  ctx.setAgent = async (next, { force = false } = {}) => {
    const v = String(next ?? "").trim().toLowerCase()
    if (!["noop", "dws", "zcode"].includes(v)) {
      throw Object.assign(new Error(`未知载体：${next}（可选 noop | dws | zcode）`), { code: "bad_agent" })
    }
    const current = String(cfg.agent ?? "noop").trim().toLowerCase()
    if (v === current) return { ok: true, agent: current, changed: false }
    let running = 0
    try {
      const map = await ctx.session.runningMap()
      running = Object.values(map ?? {}).filter((s) => s?.running === true).length
    } catch {}
    if (running > 0 && !force) {
      throw Object.assign(new Error(`旧载体还有 ${running} 个在跑的会话，切走后不再被监控；确认弃单请用强切`), { code: "agent_busy", running })
    }
    const file = persistAgent(cfg, v)
    cfg.agent = v
    const session = makeSessionAdapter(cfg, { driver, log })
    engine.session = session
    if (engine.lifecycle?.adapters) engine.lifecycle.adapters.session = session
    ctx.session = session
    if (typeof session?.driver?.reconcileOrphans === "function") {
      session.driver.reconcileOrphans().catch((e) => log(`zcode 孤儿对账失败：${e.message}`))
    }
    log(`agent 载体切换：${current} → ${v}（配置写进 ${file}${running > 0 ? `；${running} 个旧会话不再被监控` : ""}）`)
    return { ok: true, agent: v, previous: current, changed: true, runningLeft: running }
  }
  // 邮件驱动（外发通道 `send --type mail`）：验收邮件流程随 gitea 集成一并移除。
  ctx.mail = (typeof mail === "object" && mail !== null ? mail : null) ?? new MailDriver({ bin: cfg.mail?.bin ?? "agently-cli", confirmed: cfg.mail?.confirmed !== false, log })

  const httpCfg = cfg.service?.http ?? {}
  const dbFile = path.resolve(String(httpCfg.db || "~/.foreman/console.db").replace(/^~/, os.homedir()))
  const consoleStore = new ConsoleStore(dbFile)
  consoleStore.recoverOperations()
  const inbox = new InboxStore(consoleStore.db)
  ctx.inbox = inbox
  ctx.chat = createChatWorkflow(ctx)
  // SQLite 是定时任务唯一事实源；旧 config.json 只在首次初始化时补迁移默认值。
  hydrateSchedules(cfg, inbox)
  // 定义面外置（2026-12-10 用户拍板）：先把内置 lane/现有自定义任务迁移成 ~/.foreman/schedules/
  // 下的定义文件（已有文件不覆盖），再让文件覆盖生效——cron/enabled/label 以文件为准。
  ensureScheduleFiles(cfg)
  applyScheduleFileOverrides(cfg)
  // workflow 里的清理、归档也走同一本操作日志。
  engine.consoleStore = consoleStore
  engine.session.consoleStore = consoleStore
  // 前端走 Vite 构建产物（console/dist）；源码在 console/，改完跑 npm run build:console。
  const consoleDir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "console", "dist")

  // 监听地址全部来自配置：host 不是回环时，控制台用 token 挡住外部来源。
  const consoleToken = consoleTokenFor(paths)
  const startConsole = () => startConsoleHttp({
    store: consoleStore,
    ctx,
    dir: consoleDir,
    host: paths.host,
    port: paths.port,
    token: consoleToken,
    log,
    onRpc: (req) => handleRequest(ctx, req),
  })
  let consoleHttp
  try {
    consoleHttp = await startConsole()
  } catch (e) {
    // 端口被占：若占着的是 pidFile 登记的上一代本服务（僵死/U 态，2026-12-09 事故现场），
    // 强杀后自愈重试一次；陌生进程占用照旧报错等人工。
    if (e.code === "EADDRINUSE" && (await killStaleServeInstance(paths, log))) {
      try {
        consoleHttp = await startConsole()
      } catch (e2) {
        consoleStore.close()
        if (e2.code === "EADDRINUSE") {
          throw Object.assign(new Error(`端口 ${paths.port} 被别的进程占用（不是本服务，ping 不通）`), { code: "port-in-use" })
        }
        throw e2
      }
    } else {
      consoleStore.close()
      if (e.code === "EADDRINUSE") {
        throw Object.assign(new Error(`端口 ${paths.port} 被别的进程占用（不是本服务，ping 不通）`), { code: "port-in-use" })
      }
      throw e
    }
  }

  const port = consoleHttp.port
  state.port = port
  state.server = consoleHttp.server
  ctx.httpUrl = consoleHttp.url
  ctx.consoleStore = consoleStore

  const lanUrls = consoleLanUrls(paths.host, port)
  // 端口文件（纯数字一行，CLI 直接读）+ pidfile（带上端口，便于排查）。
  fs.writeFileSync(paths.portFile, `${port}\n`)
  fs.writeFileSync(
    paths.pidFile,
    JSON.stringify(
      {
        pid: process.pid,
        port,
        http: ctx.httpUrl,
        lanUrls,
        tokenFile: consoleToken ? paths.tokenFile : "",
        portFile: paths.portFile,
        startedAt: state.startedAt,
        version: state.version,
        configFile: cfg.configPath || "",
      },
      null,
      2
    ) + "\n"
  )
  log(`服务已起：pid=${process.pid} http=${ctx.httpUrl} portFile=${paths.portFile}`)
  if (lanUrls.length) log(`监听 ${paths.host}，局域网/tailscale 入口：${lanUrls.join("  ")}`)
  if (consoleToken && lanUrls.length) log(`控制台 token：${paths.tokenFile}（外部访问需带 ?token= 或 x-foreman-token 头）`)

  // 执行收工由 router Schedule 每 1 分钟直接运行这段代码，也保留手动轮询入口。
  const doPoll = async () => pollOnce(ctx)
  // herdr 事件唤醒（feat/herdr-core 阶段二）：agent 状态变化推送 → 立即跑一轮 watch，
  // 定时轮询降级为对账兜底。pollOnce 自带 busy 跳过；这里补「跑完若期间又有变化，补跑一轮」。
  const zcodeDriver = ctx.session?.driver
  if (zcodeDriver && typeof zcodeDriver.onAgentStatusChange === "function") {
    let waking = false
    let dueAgain = false
    const wake = async () => {
      if (waking) {
        dueAgain = true
        return
      }
      waking = true
      try {
        await doPoll()
      } catch (e) {
        log(`事件唤醒轮询失败：${e.message}`)
      }
      waking = false
      if (dueAgain) {
        dueAgain = false
        queueMicrotask(() => void wake())
      }
    }
    zcodeDriver.onAgentStatusChange(() => wake())
    log(`herdr 事件唤醒已挂接：agent 状态变化即时触发 watch`)
  }
  // watcher 生命周期闭环（2026-12-17 用户令）：pane 关闭/归档与服务主动空闲退进程的那一刹那，
  // 即时推 watch.exit 入箱并摘监听行；socket 不可用或事件丢失由轮询的 gone/idle 分支兜底（≤一个周期）。
  // feed 事件给的是 paneId，监听行的 target 是派单句柄（伪 id/convId）：扫账本把 paneId 换算回
  // 派单句柄（同 pane 的 key/convId/sessionId 都是同一会话的别名，命中其一即可）。
  if (zcodeDriver && typeof zcodeDriver.onPaneGone === "function") {
    zcodeDriver.onPaneGone((paneId, meta = {}) => {
      try {
        const reason = String(meta.reason ?? "pane-closed")
        for (const t of watchTargetsForPane(zcodeDriver.ledger, paneId)) {
          const out = handleWatchExit(ctx, t, { reason })
          if (out.ok && !out.skipped) log(`watcher 退出 ${t}：watch.exit 已入箱（→ ${out.owner}），监听已摘除`)
        }
      } catch (e) {
        log(`watcher 退出处理失败 ${paneId}：${e.message}（轮询兜底会重试）`)
      }
    })
  }

  const doPrPoll = null
  const doPickup = null
  let worker
  let scheduler
  const enqueueRouter = (notice = "") => {
    const envelope = normalizeEventEnvelope(typeof notice === "object" && notice !== null
      ? notice
      : { type: "router.notice", text: String(notice ?? "") })
    const book = new Book(cfg.stateFile)
    const convId = String(book.data.router?.convId ?? book.data.inspector?.convId ?? "")
    if (!envelope) return { ok: true, skipped: "empty", action: "none", convId }
    const text = envelope.text || JSON.stringify(envelope.json)
    const dedupeKey = `router:notice:${crypto.createHash("sha256").update(JSON.stringify(envelope)).digest("hex")}`
    const event = inbox.enqueue({ kind: "router.notice", text, payload: envelope, dedupeKey })
    return {
      ok: true, action: "inbox", eventId: event.id, status: event.status,
      type: envelope.type, convId,
    }
  }
  // router agent 巡检：手动触发也只调 Agent。
  const doRouter = async () => routerOnce(ctx, { force: true, scheduled: true })
  ctx.router = doRouter
  ctx.inspector = ctx.router // 旧 RPC 兼容；公开名称统一为 router agent。
  ctx.notifyRouter = async (text) => enqueueRouter(text)
  ctx.notifyInspector = ctx.notifyRouter
  // 页面上的「立即执行」：不看开关和 cron 现在是什么状态，立刻跑一轮这类任务。
  ctx.runSchedule = async (id) => {
    if (["router", "inspector"].includes(id)) return scheduler.runNow("router")
    if (customAgentSchedules(cfg).some((item) => item.id === id)) return scheduler.runNow(id)
    throw Object.assign(new Error(`${id} 没有可以立即执行的动作`), { code: "schedule_not_runnable" })
  }

  // Outbox 与 Inbox 同库不同表：业务只写外发意图，单 Dispatcher 串行调用 mail/lark adapter。
  const outbox = new OutboxStore(consoleStore.db)
  ctx.outbox = outbox
  const larkDriver = new LarkDriver({ bin: cfg.lark?.bin ?? "lark-cli", as: cfg.lark?.as ?? "user" })
  const dispatcher = new OutboxDispatcher({
    store: outbox,
    log,
    pollMs: Number(cfg.outbox?.pollMs ?? 1000),
    retryMs: Number(cfg.outbox?.retrySeconds ?? 30) * 1000,
    leaseMs: Number(cfg.outbox?.leaseSeconds ?? 120) * 1000,
    handlers: {
      mail: (event) => ctx.mail.send(event.payload),
      lark: (event) => larkDriver.send({ ...event.payload, idempotencyKey: `fm-${event.uuid}` }),
      // feishu 渠道：入站同一个 app 的 SDK client 直发（lark 渠道是 lark-cli 的另一个 app，
      // open_id/chat 成员关系都跨不过去——飞书回复推送必须走这个渠道）。
      feishu: async (event) => {
        const gw = ctx.feishu
        if (!gw || typeof gw.sendOutbound !== "function") throw new Error("飞书通道未启用（feishu.enabled=false 或启动失败），feishu 渠道不可外发")
        const r = await gw.sendOutbound(event.payload)
        // bot 本轮回复已送达：熄灭「处理中」（下一次 worker 认领会重新点亮）
        try {
          gw.clearProcessing?.()
        } catch {}
        return r
      },
      // wechat 渠道：bot.send 按 userId 直发（iLink 24h 主动窗；超窗错误进 last_error 重试链）。
      wechat: async (event) => {
        const gw = ctx.wechat
        if (!gw || typeof gw.sendOutbound !== "function") throw new Error("微信通道未启用（wechat.enabled=false 或启动失败），wechat 渠道不可外发")
        const r = await gw.sendOutbound(event.payload)
        try {
          gw.clearProcessing?.()
        } catch {}
        return r
      },
    },
  })
  ctx.outboxDispatcher = dispatcher
  outbox.onChange = () => dispatcher.wake()

  // Worker 先按结构化事件的 type 直处理；无法识别时交 router agent 判断。
  worker = new AgentWorker({
    store: inbox,
    log,
    pollMs: Number(cfg.inbox?.pollMs ?? 1000),
    retryMs: Number(cfg.inbox?.retrySeconds ?? 30) * 1000,
    leaseMs: Number(cfg.inbox?.leaseSeconds ?? 900) * 1000,
    handlers: {
      // 兼容旧的定时 router 事件；新定时轮询由 Schedule 的 script 执行器运行 pollOnce。
      router: ({ scheduled, notices }) => routerOnce(ctx, { force: true, scheduled, notices }),
      // worker 认领到聊天消息即把飞书 bot 置为「处理中」（控制台 IM 页可见）；
      // bot 的回复经 Outbox 送出后由 feishu 渠道 handler 熄灭，投递失败也熄灭（重试认领会重新点亮）。
      // 明确投递成功才算完成：deliver 只代表「键入了 pane」，还要轮询 router 转录确认消息真的
      // 进了会话（2026-11-27 #353 实测 pane run 报成功但输入被吞），超时未出现就回 Inbox 重试。
      // 确认窗口带会话态：router 在跑时消息排队等 turn 收工才上转录，deadline 顺延，
      // 否则固定 30s 会把排队误判成丢失、重试重复投递（2026-12-09 飞书消息反复投送事故）。
      "chat.message": createChatMessageHandler(ctx),
      "task.update": async (batch) => {
        const delivered = []
        for (const event of batch) delivered.push(await deliverTaskUpdate(ctx, event))
        return delivered
      },
      // watcher 退出事件（2026-12-17）：queue 给归属 Agent，不在侧边栏兜底交路由。
      "watch.exit": async (batch) => {
        const delivered = []
        for (const event of batch) delivered.push(await deliverWatchExit(ctx, event))
        return delivered
      },
    },
  })
  ctx.inboxWorker = worker
  inbox.onChange = () => worker.wake()
  // 自定义 Agent 定时任务：到点新开一条豆包会话，把提示词当首句投递；不等第一轮跑完。
  const agentScheduleRuntime = (id) =>
    (state.agentSchedules[id] ??= { lastAt: null, count: 0, lastResult: null, running: false, nextAt: "" })
  const agentSchedulePrompt = (item, session, at) => {
    const pad = (n) => String(n).padStart(2, "0")
    const when = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
    const cwd = agentScheduleCwd(item.cwd)
    return `# 定时任务：${item.label || item.id}

本会话由 Foreman 的 Agent 型定时任务「${item.label || item.id}」在 ${when} 按时开起，任务 ID：${item.id}，会话：${session}。
工作目录：${cwd}（记日志、写文件、发邮件附件的相对路径都按它解析；取不到相对路径时直接用这个前缀拼绝对路径）。
把下面这段任务当作本轮唯一目标；需要时直接调用工具取数，跑完在本会话给最终回复，不要转交给别的编排会话。

---

${String(item.prompt ?? "").trim()}
`
  }
  const runAgentSchedule = async (item) => {
    if (!item) return { ok: false, error: "定时任务不存在" }
    const runtime = agentScheduleRuntime(item.id)
    if (runtime.running) return { ok: true, skipped: "busy" }
    runtime.running = true
    const at = new Date()
    const pad = (n) => String(n).padStart(2, "0")
    const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`
    const session = `foreman-${item.id}-${stamp}`
    try {
      // cwd 跟配置走（agentScheduleCwd）：提示词里宣称的工作目录必须是会话真实 cwd。
      const delivered = await ctx.session.openNew({ name: session, prompt: agentSchedulePrompt(item, session, at), noWait: true, repo: agentScheduleCwd(item.cwd) })
      if (delivered?.ok === false) throw new Error(delivered.error || `Agent 定时任务 ${item.id} 投递失败`)
      runtime.lastAt = nowIso()
      runtime.count++
      runtime.lastResult = `已派发 ${session}`
      log(`Agent 定时任务 ${item.id} 已派发：${session}`)
      return { ok: true, dispatched: true, session, convId: String(delivered?.convId ?? "") }
    } finally {
      runtime.running = false
    }
  }
  const syncScheduleState = (items) => {
    const ids = { router: "router" }
    for (const [id, key] of Object.entries(ids)) {
      state[key].nextAt = items.find((item) => item.id === id)?.nextAt || ""
    }
    for (const item of customAgentSchedules(cfg)) {
      agentScheduleRuntime(item.id).nextAt = items.find((row) => row.id === item.id)?.nextAt || ""
    }
  }
  const buildScheduleExecutors = () => ({
    router: { type: "script", run: () => runConfiguredScript(ctx, "router") },
    ...Object.fromEntries(
      customAgentSchedules(cfg).map((item) => [item.id, { type: "agent", run: () => runAgentSchedule(item) }])
    ),
  })
  scheduler = new ScheduleRunner({
    store: inbox,
    executors: buildScheduleExecutors(),
    onChange: syncScheduleState,
    onError: (error) => log(`Schedule 异常：${error.message}`),
  })
  ctx.inboxSchedules = scheduler
  const armSchedules = () => {
    scheduler.executors = buildScheduleExecutors()
    scheduler.sync(scheduleDefinitions(cfg))
    saveScheduleSettings(inbox, cfg)
  }
  // 启动恢复：上次进程留下的 processing 事件（旧 run_id 的 lease 还没到期）放回 pending 立即重领，
  // 否则界面一直停在「投递中」直到 15 分钟 lease 过期（服务单实例，旧实例不可能再完成它们）。
  try {
    const reclaimed = inbox.reclaimProcessing?.() ?? 0
    if (reclaimed) log(`Inbox 启动恢复：${reclaimed} 条 processing 事件放回 pending 重领`)
  } catch (e) {
    log(`Inbox 启动恢复失败：${e.message}`)
  }
  worker.start()
  dispatcher.start()
  armSchedules()
  scheduler.start(Number(cfg.inbox?.schedulePollMs ?? 1000))

  // 飞书通道（openclaw 式入站）：enabled 才动态加载 SDK；WS 长连接收消息 → Inbox chat.message。
  // 回复不代推：deliver 包装带来源说明与建议命令，router agent 自己 foreman send 入 Outbox。
  // 机器人自己的外发消息按 sender=botOpenId 拦回声。启动失败只记日志，不挡服务。
  ctx.feishu = null
  const startFeishuChannel = async () => {
    if (!cfg.feishu?.enabled) return
    try {
      const { FeishuGateway } = await import("./feishu.mjs")
      const feishuGateway = new FeishuGateway({ cfg, ctx, log })
      await feishuGateway.start()
      ctx.feishu = feishuGateway
    } catch (e) {
      log(`飞书通道启动失败：${e.message}`)
      ctx.feishu = null
      ctx.feishuError = e.message
    }
  }
  const stopFeishuChannel = () => {
    try {
      ctx.feishu?.stop()
    } catch {}
    ctx.feishu = null
  }
  await startFeishuChannel()

  // 控制台「飞书」面板：读当前配置 + 通道/授权状态；保存 = 归一 → 写回 config.json → 通道热重启。
  ctx.feishuView = () => ({
    ok: true,
    config: cfg.feishu,
    gateway: ctx.feishu?.view?.() ?? null,
    error: ctx.feishuError ?? "",
  })
  ctx.applyFeishu = async (patch = {}) => {
    // groups 里界面只改 high：浅合并会把没传的 low 冲掉，这里先按层合并。
    const merged = { ...cfg.feishu, ...patch }
    if (patch.groups && typeof patch.groups === "object") merged.groups = { ...cfg.feishu.groups, ...patch.groups }
    const next = normalizeFeishuSection(merged)
    // 写回 config.json（保留其余键；文件不存在就落在解析出的配置路径上）。
    let fileData = {}
    try {
      fileData = JSON.parse(fs.readFileSync(cfg.configFile, "utf8"))
    } catch {}
    fileData.feishu = next
    fs.mkdirSync(path.dirname(cfg.configFile), { recursive: true })
    fs.writeFileSync(cfg.configFile, JSON.stringify(fileData, null, 2) + "\n")
    cfg.feishu = next
    stopFeishuChannel()
    ctx.feishuError = ""
    await startFeishuChannel()
    log(`飞书配置已保存并当场生效：enabled=${next.enabled} · 高优群 ${next.groups.high.length} · 白名单 ${next.allowUsers.length}`)
    return ctx.feishuView()
  }

  // 微信通道（个人微信 · ClawBot 官方协议）：enabled 才动态加载 SDK；iLink 长轮询收消息 → Inbox
  // chat.message。回复不代推：deliver 包装带来源说明与建议命令，router agent 自己 foreman send 入
  // Outbox。首次绑定要人扫码（二维码进 service.log 与 /api/wechat/qr.svg）；凭据落 dataDir，
  // 重启免扫码。启动失败只记日志，不挡服务。
  ctx.wechat = null
  const startWeChatChannel = async () => {
    if (!cfg.wechat?.enabled) return
    try {
      const { WeChatGateway } = await import("./wechat.mjs")
      const wechatGateway = new WeChatGateway({ cfg, ctx, log })
      await wechatGateway.start()
      ctx.wechat = wechatGateway
    } catch (e) {
      log(`微信通道启动失败：${e.message}`)
      ctx.wechat = null
      ctx.wechatError = e.message
    }
  }
  const stopWeChatChannel = () => {
    try {
      ctx.wechat?.stop()
    } catch {}
    ctx.wechat = null
  }
  await startWeChatChannel()

  // 控制台「微信」面板：读当前配置 + 通道/绑定状态；保存 = 归一 → 写回 config.json → 通道热重启。
  ctx.weChatView = () => ({
    ok: true,
    config: cfg.wechat,
    gateway: ctx.wechat?.view?.() ?? null,
    error: ctx.wechatError ?? "",
  })
  ctx.applyWeChat = async (patch = {}) => {
    const merged = { ...cfg.wechat, ...patch }
    const next = normalizeWeChatSection(merged)
    let fileData = {}
    try {
      fileData = JSON.parse(fs.readFileSync(cfg.configFile, "utf8"))
    } catch {}
    fileData.wechat = next
    fs.mkdirSync(path.dirname(cfg.configFile), { recursive: true })
    fs.writeFileSync(cfg.configFile, JSON.stringify(fileData, null, 2) + "\n")
    cfg.wechat = next
    stopWeChatChannel()
    ctx.wechatError = ""
    await startWeChatChannel()
    log(`微信配置已保存并当场生效：enabled=${next.enabled} · 白名单 ${next.allowUsers.length}`)
    return ctx.weChatView()
  }

  // 控制台「项目」面板：读当前产品/工程；保存 = 同 loadConfig 一套校验 → 原子写回 config.json →
  // 原地热替换 cfg.products/cfg.repos（项目目录/基线/worktreeHook 等项目元数据）。
  ctx.productsView = () => ({ ok: true, configFile: cfg.configFile, products: cfg.products })
  ctx.applyProducts = (patch = {}) => {
    const list = Array.isArray(patch.products) ? patch.products : []
    if (!list.length) throw new Error("products 不能为空（至少保留一个产品与一条 repos）")
    // 校验与 loadConfig 同一套 normalize（repo 正则、dir/base 必填、promptFile 存在性）。
    const next = normalizeProducts({ ...cfg, products: list }, path.dirname(cfg.configFile))
    // 原子写回 config.json（保留其余键；tmp+rename 防半截文件，同 persistAgent）。
    let fileData = {}
    try {
      fileData = JSON.parse(fs.readFileSync(cfg.configFile, "utf8"))
    } catch {}
    fileData.products = next
    fs.mkdirSync(path.dirname(cfg.configFile), { recursive: true })
    const tmp = `${cfg.configFile}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(fileData, null, 2) + "\n")
    fs.renameSync(tmp, cfg.configFile)
    // 热替换：保持 loadConfig 的共享引用不变式（cfg.repos 与 products[].repos 同一批对象）。
    cfg.products = next
    cfg.repos = next.flatMap((p) => p.repos)
    log(`项目配置已保存并当场生效：${next.length} 个产品 · ${cfg.repos.length} 条工程`)
    return { ...ctx.productsView(), warnings: [] }
  }

  // 页面上启停定时任务：改内存 cfg → 写 SQLite → 立刻重排定时器，不再写 config.json。
  const schedulesView = () => listSchedules(cfg, state)
  const workHoursView = () => ({
    days: [...(cfg.workHours?.days ?? [1, 2, 3, 4, 5])],
    start: String(cfg.workHours?.start ?? "08:30"),
    end: String(cfg.workHours?.end ?? "18:30"),
  })
  ctx.schedules = schedulesView
  ctx.workHours = workHoursView
  ctx.applySchedules = (patch = {}) => {
    applySchedules(cfg, patch)
    armSchedules()
    const view = schedulesView()
    log(`定时任务已写入 SQLite：${Object.keys(patch).join(",")}`)
    log(`定时任务开关：${view.map((s) => `${s.id}=${s.enabled ? "on" : "off"}`).join(" ")}`)
    return view
  }
  // 新建 Agent 定时任务：写 cfg → 重排定时器（落 SQLite）→ 首次触发排到下一个 cron 点。
  // 不重启、不改配置文件；要立刻跑一次走 /api/schedules/run。
  ctx.createSchedule = (input = {}) => {
    const { item, created } = createAgentSchedule(cfg, input)
    armSchedules()
    if (created) {
      const next = firstRunAt(item.cron, new Date())
      inbox.db.prepare("UPDATE agent_schedules SET next_at = ?, updated_at = ? WHERE id = ?")
        .run(next ? next.toISOString() : null, nowIso(), item.id)
      agentScheduleRuntime(item.id).nextAt = next ? next.toISOString() : ""
    }
    log(`Agent 定时任务已${created ? "新建" : "覆盖"}：${item.id} · ${item.cron} · ${item.enabled ? "启用" : "停用"}`)
    return schedulesView()
  }

  const close = async () => {
    if (state.closed) return
    state.closed = true
    if (state.interval) clearInterval(state.interval)
    if (state.routerInterval) clearTimeout(state.routerInterval)
    if (state.routerKick) clearTimeout(state.routerKick)
    await scheduler?.stop()
    await dispatcher?.stop()
    await worker?.stop()
    try {
      ctx.feishu?.stop()
    } catch {}
    await new Promise((r) => consoleHttp.server.close(r))
    consoleStore.close()
    // 只删自己的端口文件（端口号对得上才删）。
    try {
      if (Number(fs.readFileSync(paths.portFile, "utf8").trim()) === port) fs.unlinkSync(paths.portFile)
    } catch {}
    // 只删 pidfile 是自己的那一份。
    try {
      const d = JSON.parse(fs.readFileSync(paths.pidFile, "utf8"))
      if (d?.pid === process.pid) fs.rmSync(paths.pidFile, { force: true })
    } catch {}
    log(`服务已停：pid=${process.pid}`)
  }
  ctx.close = close
  ctx.poll = doPoll

  return {
    server: consoleHttp.server, close, poll: doPoll, router: doRouter, inspector: doRouter,
    worker, inbox, outbox, dispatcher, schedules: scheduler, port, portFile: paths.portFile, http: ctx.httpUrl,
    // 载体查看/热切换与引擎透出（控制台与测试用）；ctx 给测试直通 feishu 面板等方法。
    getAgent: ctx.getAgent, setAgent: ctx.setAgent, engine, ctx, cfg,
  }
}

// paneId → 派单句柄集合：监听行的 target 是派单时返回的句柄（伪 id/convId），herdr feed 事件
// 给的是 paneId——扫会话账本互查，同 pane 的 key/convId/sessionId 都是同一会话的别名。
export function watchTargetsForPane(ledger, paneId) {
  const pid = String(paneId ?? "").trim()
  const targets = new Set()
  if (!pid) return targets
  for (const e of Object.values(ledger?.data?.sessions ?? {})) {
    if (String(e?.paneId ?? "") !== pid) continue
    for (const k of [e.convId, e.key, e.sessionId]) {
      const v = String(k ?? "").trim()
      if (v) targets.add(v)
    }
  }
  return targets
}

// ---- watcher 生命周期闭环（2026-12-17 用户令）----
// 被监听进程退出（归档/pane 关闭/空闲退进程/TUI 外部退出）的统一入口：
// ① 推一条 watch.exit 入箱（投 notifyTo，解析不到回落 router）——先入箱后删行，至少一次；
// ② 摘掉监听行（book.watch + 内存 watchers），status 列表随之收敛。
// 幂等：入箱 dedupeKey=watch.exit:<target> 永久去重，摘行后不再有该 watcher。
// push=false 是存量处置：部署前已标记 gone 的监听不补推事件（收工结论早已投过，补推只是噪音），只静默摘行。
export function handleWatchExit(ctx, target, { reason = "", detectedAt = new Date(), push = true } = {}) {
  const key = String(target ?? "").trim()
  if (!key) return { ok: false, reason: "bad-target" }
  const book = new Book(ctx.cfg.stateFile)
  const watcher = (book.watch ?? []).find((w) => String(w?.target ?? "") === key)
  if (!watcher) return { ok: true, skipped: "no-watch" } // 已摘过（重复事件/轮询兜底撞上即时回调）
  let published = null
  if (push) {
    try {
      published = enqueueWatchExit({ ...ctx, book }, { watcher, reason, detectedAt })
    } catch (e) {
      return { ok: false, reason: `enqueue-failed:${e.message}` } // 入箱失败：不摘行，下一轮/下一个事件重试
    }
    if (!published.ok) return published // 无 inbox/无账本/无归属：不摘行，归属齐了再推
  }
  book.delWatch(key)
  ctx.state.watchers?.delete(key)
  return published ?? { ok: true, skipped: "silent-clean" }
}

// 跑一轮：现读 book → 观察 watcher 状态与最终回复 → 只写 task.update Inbox；Worker 投递后才消费指纹。
export async function pollOnce(ctx) {
  const { state, cfg, session, log } = ctx
  // 直接构造 ctx 的调用方（测试/脚本）没有 engine 时补一个，保证流程事件照样发。
  const engine = ctx.engine ?? new WorkflowEngine({ cfg, session, log })
  if (state.polling) return { checked: 0, settled: 0, notified: 0, steered: 0, skipped: "busy" }
  state.polling = true
  const out = { checked: 0, settled: 0, notified: 0, steered: 0, deliveryAlerts: 0 }
  try {
    const book = new Book(cfg.stateFile)
    const watchers = watchersFor(book, cfg)
    state.watchers = new Map(watchers.map((w) => [String(w.target), { ...w }]))

    // 先读一次侧边栏（不切窗口）：还在跑的会话只看这里，不逐条 status。
    // 否则每 20s 轮询都会把用户窗口 goto 到被监听的会话上（表现为「一直被切回某条会话」）。
    let sidebar = null
    if (typeof session.runningMap === "function") {
      try {
        sidebar = await session.runningMap()
      } catch (e) {
        // 读不到侧边栏就退化为老行为（逐条 status），不因此漏掉通知。
        log(`读侧边栏状态失败，本轮退回逐条 status：${e.message}`)
      }
    }

    // 空闲保管 watcher 的 TUI 探活（每轮至多读一次 agent 清单；读不到=未知，不当退出）。
    // watcher.target 是派单句柄（伪 id/convId），要先经会话账本换算成 paneId 再对 agent 清单——
    // 直接拿 target 判会把活会话误判成退出。账本解析不到或没有 paneId 的一律不当退出。
    let livePanes
    let livePanesRead = false
    const tuiGone = async (target) => {
      const ledger = session?.driver?.ledger
      if (typeof session?.livePaneIds !== "function" || typeof ledger?.resolve !== "function") return false
      const paneId = String(ledger.resolve(target)?.paneId ?? "").trim()
      if (!paneId) return false
      if (!livePanesRead) {
        livePanesRead = true
        livePanes = await session.livePaneIds().catch(() => null)
      }
      return livePanes ? !livePanes.has(paneId) : false
    }

    for (const w of watchers) {
      out.checked++
      const rec = state.watchers.get(String(w.target))
      // 本轮运行中条目可能已被 watch.exit 即时回调摘除（pane 退出回调不走 state.polling 闸门，
      // 可插进上面任一 await 间隙）：退出已即时入箱处理完毕，本轮跳过即可，
      // 下一轮清单重建自然不再含它。判空一次覆盖下面全部 rec.lastPhase 写点。
      if (!rec) continue
      const key = String(w.target)
      const side = sidebar?.[key]
      // 监听的主判据就是侧边栏的 running：
      // - 在跑 → 只记一笔，不读 status/info（这两个都要 goto，会一遍遍把用户窗口拽到这条会话上）；
      // - 这次收工已经处理过 → 直接跳过，一个字节都不读；
      // - 没在跑、还没处理过 → 收工这轮读一次 status 判结论，该通知就通知。
      // 侧边栏再把它报成 running，或 resume/重派显式 steer 时才清掉 idle，等下一次收工。
      // 即使 runningMap 暂时不可用，也不能为了确认同一份 RESULT 每轮重复 status。
      book.reload()
      const led = book.notified[key] ?? {}
      if (side?.running) {
        if (led.idle) book.clearIdle(key)
        if (led.gone) book.clearGone(key)
        // running 只是「还在跑」，不产生业务信息：只落本地账本，不入箱、不投递编排。
        // 编排只需要收工（finished/settled）；进程退出另有 watch.exit 通道（见下面 gone 分支）。
        if (led.observedPhase !== "running") book.markTaskObserved(key, "running")
        rec.lastPhase = "running"
        rec.lastPollAt = nowIso()
        continue
      }
      // 侧边栏里根本没有这条（已归档/已收起）：不读 status——status 切不过去，只会回
      // 「侧边栏里没有任务」，每轮刷一次日志、白拽一次窗口。
      // 生命周期闭环（2026-12-17 用户令）：第一次见到退出（led.gone 还没记过）→ 推 watch.exit
      // 入箱并摘监听行；之前已记过 gone 的（部署前遗留，或上一轮入箱失败留下的）→ 静默摘行
      // 不补推事件（收工结论早已正常投过，补推只是噪音）。
      if (sidebar && !side) {
        const freshExit = !led.gone
        if (freshExit) {
          book.markTaskObserved(key, "gone")
          book.markGone(key)
        }
        rec.lastPhase = "gone"
        rec.lastPollAt = nowIso()
        const exitOutcome = handleWatchExit(ctx, key, { reason: "session-gone", push: freshExit })
        if (exitOutcome.ok && !exitOutcome.skipped) {
          log(`watcher 退出 ${w.name || key}：watch.exit 已入箱（→ ${exitOutcome.owner}），监听已摘除`)
        } else if (exitOutcome.ok && exitOutcome.skipped === "silent-clean") {
          log(`watcher 存量 gone 静默清理 ${w.name || key}：监听已摘除（不补推事件）`)
        }
        continue
      }
      // 又回到侧边栏里了：清 gone，这一轮重新判一次（中间可能又跑完过一轮）。
      if (side && led.gone) {
        book.clearGone(key)
      }
      if (led.idle) {
        rec.lastPhase = "idle"
        rec.lastPollAt = nowIso()
        // 空闲保管中的 watcher：TUI 进程已不在（外部退出/被杀）→ 同一退出处理。
        // 服务自己杀的空闲 TUI 走 zcodedrv 回调即时处理；这里轮询兜底，顺带兜服务重启丢定时器的场景。
        if (await tuiGone(key)) {
          rec.lastPhase = "tui-gone"
          const exitOutcome = handleWatchExit(ctx, key, { reason: "tui-exited" })
          if (exitOutcome.ok && !exitOutcome.skipped) {
            log(`watcher 退出 ${w.name || key}：TUI 进程已消失，watch.exit 已入箱（→ ${exitOutcome.owner}），监听已摘除`)
          }
        }
        continue
      }
      // 收工处理完（无论通知了还是没什么可通知）就落成 idle。
      // 后续只有侧边栏 running 或 resume/重派 steer 才唤醒；runningMap 失败也不能重复读旧 RESULT。
      const park = () => new Book(cfg.stateFile).markIdle(key)
      let status
      try {
        status = await session.status(w.target)
      } catch (e) {
        state.dwsErrors++
        log(`载体 status ${w.target} 失败：${e.message}`)
        continue
      }
      const prev = book.notified[key] ?? {}
      // 同一指纹最多尝试 maxAttempts 次：载体 send 会「消息到了却报发送失败」，
      // 不封顶就会每轮 poll 补发一次，把调用方会话刷成重复通知。
      const decision = judgePoll(prev, status, { maxAttempts: notifyMaxAttempts(cfg) })
      rec.lastPhase = decision.phase
      rec.lastFingerprint = decision.fingerprint
      rec.lastPollAt = nowIso()
      if (decision.phase === "finished" || decision.phase === "settled" || decision.phase === "failed") out.settled++
      if (!decision.shouldNotify) {
        // status 说还在跑（侧边栏那一下是慢半拍）就别落 idle，下一轮再看。
        if (decision.phase !== "running") {
          // resume 先清 idle，侧边栏和 status 却可能还没进入新一轮；此时读到的旧指纹
          // 不能再次落 idle，否则真正的新 RESULT 会被上面的 idle 分支永久跳过。
          const waitingForResumedResult = (decision.phase === "finished" || decision.phase === "failed")
            && Boolean(prev.wokeAt) && prev.fingerprint === decision.fingerprint
          // 同一指纹重试到上限还没送达：明确记一条日志再休眠，免得以后查不到「为什么没回」。
          const attempts = Number(prev.attempts ?? 0)
          const gaveUp = (decision.phase === "finished" || decision.phase === "failed")
            && prev.fingerprint === decision.fingerprint
            && attempts >= notifyMaxAttempts(cfg)
          if (gaveUp) log(`放弃通知 ${w.target}：同一结论已尝试 ${attempts} 次仍未送达（${prev.lastError || "无错误信息"}）`)
          if (!waitingForResumedResult) park()
        }
        continue
      }

      // 跑完且指纹变了：只读取最终回复并写持久 Inbox。不得在这里解析 RESULT、
      // 推进工单业务状态、push/开 PR 或直接给编排发消息；这些决定统一交给所属编排。
      // Turn failed（status=error）条目的 lastReply 是空的：结论就是失败原因本身（master 口径）；
      // lastReply 有内容时仍优先原文——可能是中断文案，走 Turn failed 自动续跑链（followups 口径）。
      let finalText = ""
      let info = null
      try {
        info = await session.info(w.target)
        finalText = String(info?.lastReply ?? "").trim()
      } catch (e) {
        state.dwsErrors++
        log(`载体 info ${w.target} 失败：${e.message}`)
      }
      // 结论真值同源轮次状态（2026-12-10）：会话库直读优先——载体的 lastReply 会陈旧/拿不到
      // （交付会话收工通知只剩状态壳）。zcode 载体才有 finalReply；读不到回落上面载体口径。
      try {
        const dbText = String(await session.finalReply?.(w.target) ?? "").trim()
        if (dbText) finalText = dbText
      } catch {}
      if (!finalText && decision.phase === "failed") {
        finalText = `这一轮失败：${String(status?.error ?? "").trim() || "载体未给出失败原因"}`
      }

      // 假收工过滤（researcher-1030）：模型尚未作答（0 token/无 assistant 输出），「最终回复」
      // 只是任务包回显的出生画面——不是结论，投出去路由会误判死亡并重派双跑。
      // 不投递、不置 finished：落 unborn + idle 等侧边栏 running 唤醒重判；挂起超时由告警 sweep 提醒路由。
      if (finalReplyUnborn(info)) {
        book.markTaskObserved(key, "unborn", { fingerprint: decision.fingerprint })
        book.markIdle(key, { fingerprint: decision.fingerprint })
        rec.lastPhase = "unborn"
        rec.lastPollAt = nowIso()
        log(`假收工过滤 ${w.target}：会话没有任何模型输出（任务包回显/出生画面），不投递、保持等待`)
        continue
      }

      // Turn failed 自动续跑（specs-139）：最终回复是中断文案时先自动 steer 一次续跑；
      // 同一轮中断最多 steer turnFailedAutoResumeMax 次（默认 1）防循环，用完才投「需人工介入」。
      const failedShape = turnFailedShape(finalText)
      let steerCount = 0
      if (failedShape) {
        steerCount = Number((book.notified[key] ?? {}).autoSteer?.count ?? 0)
        const steerCap = turnFailedAutoResumeMax(cfg)
        if (steerCount < steerCap && typeof session.steer === "function") {
          try {
            await session.steer(w.target, TURN_FAILED_RESUME_TEXT)
            book.markAutoSteer(key, decision.fingerprint)
            // 指纹先记一笔：续跑轮还没出结果，别每轮 poll 重复消费同一份中断文案。
            book.markAttempted(key, decision.fingerprint, { phase: decision.phase, chars: status?.chars ?? 0, error: "turn-failed-auto-resume" })
            out.steered++
            log(`Turn failed 自动续跑 ${w.target}：已 steer 续跑（本轮第 ${steerCount + 1} 次）`)
            continue
          } catch (e) {
            log(`Turn failed 自动续跑 ${w.target} 失败：${e.message}；改投需人工介入`)
          }
        }
      }

      // 走到交付仍是中断形态（上限用完/续跑失败/开关关闭）：按「需人工介入」投递，附中断点摘要。
      // 但 steer 后侧边栏翻 running 有延迟：宽限窗内读到的还是上一轮中断文案，先等一轮再看。
      let deliverPhase = decision.phase
      let turnFailedItems = []
      if (failedShape) {
        const steeredAt = Date.parse((book.notified[key] ?? {}).autoSteer?.at ?? "")
        if (Number.isFinite(steeredAt) && Date.now() - steeredAt < turnFailedResumeGraceMs(cfg)) {
          rec.lastPhase = "resume-wait"
          rec.lastPollAt = nowIso()
          log(`Turn failed 续跑宽限 ${w.target}：续跑轮还在起步，等侧边栏 running 或新指纹再判`)
          continue
        }
        deliverPhase = "unfinished"
        turnFailedItems = [turnFailedMissing(finalText, steerCount)]
      }

      if (ctx.engine?.paused?.("notify")) {
        log(`任务事件跳过 ${w.target}：通知节点已暂停`)
        continue
      }
      // 已归档的会话不再补一条重复结论；其余任务一律经 task.update 事件路由。
      const issKey = String(w.issueKey ?? "")
      const book2 = new Book(cfg.stateFile)
      const iss = issKey ? book2.issue(issKey) : null
      const published = enqueueTaskUpdate({ ...ctx, book: book2 }, {
        watcher: w,
        phase: deliverPhase,
        fingerprint: decision.fingerprint,
        finalText,
        missing: turnFailedItems,
      })
      if (!published.ok) {
        log(`任务事件未入箱 ${w.target}：${published.reason}；不落 idle，下一轮重试`)
        continue
      }
      out.enqueued = (out.enqueued ?? 0) + (published.status === "pending" ? 1 : 0)
      rec.eventQueuedAt = nowIso()
      log(`任务事件已入箱 ${w.target}：${decision.phase} → ${published.owner}（等待 Worker 投递）`)
      // 关键：enqueue 只代表持久化，不能 park；deliverTaskUpdate 成功 queue 后才 markIdle。
    }
    // 回投滞留 / 出生画面超时告警（可靠性三修 C）：结论入箱后迟迟没送达、或 unborn 挂起超时，
    // 主动提醒路由（复用 notifyRouter 通道）。失败只记日志，不影响本轮轮询结果。
    try {
      const swept = await sweepDeliveryAlerts(ctx, { watchers })
      if (swept.alerted) out.deliveryAlerts = swept.alerted
    } catch (e) {
      log(`回投滞留告警 sweep 失败：${e.message}`)
    }
    // 收口工单的编排会话已随 gitea 集成移除；这里不再有归档动作。
    state.lastPollAt = nowIso()
    state.pollCount++
    state.lastPollResult = `检查 ${out.checked} · 收工 ${out.settled} · 通知 ${out.notified} · 续跑 ${out.steered}`
  } finally {
    state.polling = false
  }
  return out
}

export function boundInitiators(book) {
  const m = new Map()
  for (const [key, it] of Object.entries(book?.issues ?? {})) {
    if (!String(it?.agentConvId ?? "").trim()) continue
    const orch = String(it?.orchestrator ?? "").trim()
    if (!orch) continue
    if (!m.has(orch)) m.set(orch, [])
    m.get(orch).push(key)
  }
  return [...m.entries()].map(([convId, issues]) => ({ convId, issues }))
}

// 废弃命令名单（2026-12-11 用量统计后标记）：执行照旧但每次进日志；观察期内仍无使用就整条删除。
// 依据=~/.foreman/cmd-usage.json 与 zcode 会话库全量历史（agent 调用），零使用或数周前个位数使用。
export const DEPRECATED_COMMANDS = new Map([
  ["poll", "0 CLI 使用（主轮询由调度内部跑，仅弃用手动入口）"],
  ["orch show", "2 次，最近 2026-11-23"],
  ["outbox run", "1 次，2026-11-23（Dispatcher 本来就自动消费）"],
])

export async function handleRequest(ctx, req) {  const id = req?.id
  const ok = (extra) => ({ id, ok: true, ...extra })
  const fail = (error, message) => ({ id, ok: false, error, message })
  const cmd = String(req?.cmd ?? "")
  // 用量账 + 废弃告警：每个 RPC 记一笔（ping 除外），废弃命令额外进日志。
  // 记账失败绝不影响命令执行——这是统计辅助，不是关键路径。
  try {
    if (cmd && cmd !== "ping") {
      const usageFile = ctx?.cfg?.stateFile
        ? path.join(path.dirname(ctx.cfg.stateFile), "cmd-usage.json")
        : ""
      if (usageFile) {
        let usage = {}
        try { usage = JSON.parse(fs.readFileSync(usageFile, "utf8")) } catch {}
        const rec = usage[cmd] ?? { n: 0 }
        rec.n += 1
        rec.lastAt = nowIso()
        usage[cmd] = rec
        const tmp = `${usageFile}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(usage, null, 2))
        fs.renameSync(tmp, usageFile)
      }
    }
    if (DEPRECATED_COMMANDS.has(cmd)) {
      ctx?.log?.(`[废弃] ${cmd}：${DEPRECATED_COMMANDS.get(cmd)}；观察期后删除`)
    }
  } catch {}

  if (cmd === "ping") {
    return ok({
      pid: process.pid,
      version: ctx.state.version,
      uptimeMs: Date.now() - new Date(ctx.state.startedAt).getTime(),
      startedAt: ctx.state.startedAt,
      pollSeconds: ctx.cfg.pollSeconds,
      watchers: ctx.state.watchers.size,
      workHours: { config: ctx.cfg.workHours ?? null, active: inWorkHours(ctx.cfg), now: nowIso() },
      http: ctx.httpUrl || "",
      port: ctx.state.port ?? null,
      portFile: ctx.cfg.service?.http?.portFile ?? "",
    })
  }

  // router 编排专用：foreman 亲自开编码/审查工作会话（yolo，不卡审批），收工自动通知 router。
  // CreateSession 子会话是 build 模式必然卡审批（2026-11-27 实测），协议已弃用。
  if (cmd === "session open") {
    try {
      return ok(await openWorkSession(ctx, req))
    } catch (e) {
      return fail(e.code || "session-open-failed", e.message)
    }
  }

  // router 编排专用：归档一条工作/监听会话（名字别名优先解析；router 现役会话拒绝，走 /clear 轮换）。
  // 无工单绑定的 finished 会话此前只能手工 close herdr workspace（2026-12-09 路由痛点 #19）。
  if (cmd === "session archive") {
    const target = String(req?.target ?? "").trim()
    if (!target) return fail("bad_request", "session archive 需要 target（会话名或 convId）")
    if (typeof ctx.chat?.archive !== "function") return fail("no-session-adapter", "当前载体不支持归档")
    try {
      return ok(await ctx.chat.archive({ target, name: target }))
    } catch (e) {
      return fail(e.code || "session-archive-failed", e.message)
    }
  }

  // 给既有工作会话发一条消息：mode=steer 插进当前轮（默认），queue 排到当前轮之后（输入排队，立即返回）。
  if (cmd === "session message") {
    const target = String(req?.target ?? "").trim()
    const text = String(req?.text ?? "").trim()
    const mode = String(req?.mode ?? "steer").trim().toLowerCase() || "steer"
    if (!target || !text) return fail("bad_request", "session message 需要 target 与 text")
    if (!["steer", "queue"].includes(mode)) return fail("bad_request", `session message 的 mode 只能是 steer|queue，现在是：${req?.mode}`)
    const fn = mode === "queue" ? "queue" : "steer"
    if (typeof ctx.session?.[fn] !== "function") return fail("no-session-adapter", `当前载体不支持 ${fn}（会话载体才有）`)
    try {
      const r = await ctx.session[fn](target, text)
      // 显式续说就是重新派活：清掉上一轮收工落下的 idle/gone，pollOnce 才会重新判这轮收工并投递；
      // 不清的话 watch 会一直睡着，续说的结论永远通知不到编排（2026-12-09 验收会话事故）。
      new Book(ctx.cfg.stateFile).clearIdle(target)
      new Book(ctx.cfg.stateFile).clearGone(target)
      ctx.log?.(`工作会话发消息：${target}（${mode}，${text.length} 字）`)
      return ok(r)
    } catch (e) {
      return fail(e.code || "session-message-failed", e.message)
    }
  }

  if (cmd === "orch show") {
    const book = new Book(ctx.cfg.stateFile)
    const target = orchestratorTarget(book)
    const workers = Object.entries(book.issues ?? {})
      .filter(([, it]) => String(it?.agentConvId ?? "").trim())
      .map(([key, it]) => ({
        issueKey: key,
        state: String(it?.state ?? ""),
        agent: String(it?.agent ?? ""),
        convId: String(it?.agentConvId ?? ""),
        orchestrator: String(it?.orchestrator ?? ""),
      }))
    return ok({
      enabled: sessionFlowEnabled(ctx.cfg),
      orchestrator: orchestratorInfo(book),
      bound: !!target,
      // 自动接单：工作会话绑到这张单自己的编排会话（issues[键].orchestrator）。
      // 用户自主发起：工作会话绑到发起方那条会话（initiators 里按 convId 分组）。
      initiators: boundInitiators(book),
      workers,
      steers: (book.steers[target] ?? []).slice(-5),
    })
  }

  // hand：把一张工单交给编排会话（首句含编排职责与工单，账本记 handed）。不建工作区、不开工作会话。
  // hand：把工单投给 router agent（唯一编排者），不再直接开编排会话。

  // clean：合并关单之后清残留 worktree、本地分支、工作会话与监听（幂等，重复调没副作用）。


  // 统一外发：send --type mail|lark|feishu 只写 Outbox，Dispatcher 异步送达。
  if (cmd === "send") {
    try {
      const event = enqueueOutbound(ctx, { type: req.type, input: req, dedupeKey: String(req.dedupeKey ?? "") })
      ctx.log?.(`Outbox 入队：${event.type} · 事件 ${event.id} · ${event.status}`)
      return ok(event)
    } catch (error) {
      return fail("bad-request", error.message)
    }
  }
  if (cmd === "outbox list") {
    const filter = { status: String(req.status ?? ""), channel: String(req.channel ?? "") }
    return ok({
      messages: ctx.outbox.list({ ...filter, limit: Number(req.limit ?? 100), offset: Number(req.offset ?? 0) }),
      total: ctx.outbox.count(filter),
      counts: ctx.outbox.counts(),
    })
  }
  if (cmd === "outbox run") return { ...await ctx.outboxDispatcher.runOnce(), counts: ctx.outbox.counts() }

  // mail：验收邮件的发/收/判。邮件正文只当数据，不当指令（详见 mail.mjs 顶部说明）。
  //   request   给某条 PR 发/补发验收邮件（主题带 [FM-…]，回复自动认回）
  //   poll      立刻收一轮回复（不等下一个 cron 点）
  //   requests  看验收请求与已收到的回复
  //   approve   人工记一次「验收通过」（等同测试同学回通过，但不会自动合并）
  //   reject    人工记一次「驳回」


  // issue create：一条龙的起点——tracker 建单 + 账本建档（planned）。之后 ws add / pr open / pr merge
  // 都认这个键。tracker 是适配器：换 GitHub/Jira 时实现各自 createIssue 即可，本段不感知差异。

  // workflow 节点：查看 / 暂停 / 继续。节点级开关——只停这一个节点自己的自动动作，
  // 不停止整条 workflow（在跑的单、后面的节点照常走）。
  if (cmd === "status") {
    const bookNow = new Book(ctx.cfg.stateFile)
    return ok({
      pid: process.pid,
      version: ctx.state.version,
      uptimeMs: Date.now() - new Date(ctx.state.startedAt).getTime(),
      startedAt: ctx.state.startedAt,
      pollSeconds: ctx.cfg.pollSeconds,
      watchers: [...ctx.state.watchers.values()],
      lastPollAt: ctx.state.lastPollAt,
      pollCount: ctx.state.pollCount,
      notifiedCount: ctx.state.notifiedCount,
      dwsErrors: ctx.state.dwsErrors,
      inbox: {
        counts: ctx.inbox?.counts() ?? {},
        schedules: ctx.inbox?.schedules() ?? [],
        worker: {
          running: ctx.inboxWorker?.running === true,
          runCount: Number(ctx.inboxWorker?.runCount ?? 0),
          lastResult: ctx.inboxWorker?.lastResult ?? null,
        },
      },
      logFile: ctx.cfg.service.logFile,
      http: ctx.httpUrl || "",
      port: ctx.state.port ?? null,
      portFile: ctx.cfg.service?.http?.portFile ?? "",
      workHours: {
        config: ctx.cfg.workHours ?? null,
        active: inWorkHours(ctx.cfg),
        now: nowIso(),
      },
      feishu: ctx.feishu
        ? { ...(ctx.feishu.view?.() ?? { enabled: true, running: true }) }
        : {
            enabled: ctx.cfg.feishu?.enabled === true,
            running: false,
            ...(ctx.feishuError ? { error: ctx.feishuError } : {}),
          },
      wechat: ctx.wechat
        ? { ...(ctx.wechat.view?.() ?? { enabled: true, running: true }) }
        : {
            enabled: ctx.cfg.wechat?.enabled === true,
            running: false,
            ...(ctx.wechatError ? { error: ctx.wechatError } : {}),
          },
      // 产品分组：每个产品一套仓库 + 自己的提示词/监控目录。
      products: (ctx.cfg.products ?? []).map((p) => ({
        name: p.name,
        repos: p.repos.map((r) => r.repo),
        promptFile: p.promptFile || ctx.cfg.deliver?.promptFile || "",
        projectDir: p.projectDir || ctx.cfg.deliver?.projectDir || "",
      })),
      router: {
        ...(new Book(ctx.cfg.stateFile).data.router ?? new Book(ctx.cfg.stateFile).data.inspector ?? {}),
        running: ctx.state.router?.running === true,
        nextAt: ctx.state.router?.nextAt ?? "",
      },
      // 旧控制台字段兼容；新调用方读取 router。
      inspector: {
        ...(new Book(ctx.cfg.stateFile).data.router ?? new Book(ctx.cfg.stateFile).data.inspector ?? {}),
        running: ctx.state.router?.running === true,
        nextAt: ctx.state.router?.nextAt ?? "",
      },
      workflow: {
        // 两条流程（own 自有工单 / review 他人 PR）+ 节点（含暂停状态与累计执行次数）+ 在跑实例。
        workflows: ctx.engine?.workflows() ?? [],
        stages: ctx.engine?.stages() ?? [],
        nodes: ctx.engine?.nodes() ?? [],
        active: {
          own: ctx.engine?.active?.("own")?.length ?? 0,
          review: ctx.engine?.active?.("review")?.length ?? 0,
        },
        runs: ctx.engine?.runs?.(20) ?? [],
        recent: (ctx.engine?.lifecycle.history ?? []).slice(-12),
        archiveAfterMerge: ctx.cfg.workflow?.archiveAfterMerge !== false,
      },
    })
  }

  if (cmd === "watch add") {
    const target = String(req?.target ?? "").trim()
    if (!target) return fail("bad_request", "watch add 需要 target")
    const repo = String(req?.repo ?? "")
    const number = req?.number ?? null
    const entry = {
      target,
      name: String(req?.name ?? target),
      // repo + number 能推出 issueKey 就写上：后面推进工单状态、合并后关单都靠它，
      // 缺了会出现「PR 合了、通知也发了，但工单还挂在 working」。
      issueKey: req?.issueKey ?? (repo && number ? `${repo}#${number}` : null),
      repo,
      number,
      notifyTo: String(req?.notifyTo ?? ""),
      parent: String(req?.orchestrator ?? ""),
    }
    const book = new Book(ctx.cfg.stateFile)
    const saved = book.setWatch(entry)
    ctx.state.watchers.set(target, { ...saved, source: "watch" })
    return ok({ watcher: saved })
  }

  if (cmd === "watch remove") {
    const target = String(req?.target ?? "").trim()
    if (!target) return fail("bad_request", "watch remove 需要 target")
    const book = new Book(ctx.cfg.stateFile)
    const removed = book.delWatch(target)
    ctx.state.watchers.delete(target)
    return ok({ removed })
  }

  if (cmd === "watch list") {
    return ok({ watchers: [...ctx.state.watchers.values()] })
  }

  if (cmd === "poll") {
    const r = await ctx.poll()
    return ok(r)
  }


  if (cmd === "chat send") {
    if (!ctx.chat) return fail("chat-unavailable", "Chat 不在当前服务里")
    return ok(await ctx.chat.send(req))
  }

  if (cmd === "chat messages") {
    if (!ctx.chat) return fail("chat-unavailable", "Chat 不在当前服务里")
    return ok(await ctx.chat.messages())
  }

  if (cmd === "chat messagesFor") {
    if (!ctx.chat) return fail("chat-unavailable", "Chat 不在当前服务里")
    if (typeof ctx.chat.messagesFor !== "function") return fail("chat-unavailable", "当前 chat 不支持按会话读取")
    return ok(await ctx.chat.messagesFor(req.target))
  }

  if (cmd === "chat clear") {
    if (!ctx.chat) return fail("chat-unavailable", "Chat 不在当前服务里")
    if (typeof ctx.chat.clear !== "function") return fail("chat-unavailable", "当前 chat 不支持 /clear")
    try {
      return ok(await ctx.chat.clear())
    } catch (e) {
      return fail(e.code || "chat-clear-failed", e.message)
    }
  }

  if (cmd === "chat archive") {
    if (!ctx.chat) return fail("chat-unavailable", "Chat 不在当前服务里")
    if (typeof ctx.chat.archive !== "function") return fail("chat-unavailable", "当前 chat 不支持归档")
    try {
      return ok(await ctx.chat.archive(req))
    } catch (e) {
      return fail(e.code || "chat-archive-failed", e.message)
    }
  }

  if (cmd === "inbox list") {
    const status = String(req.status ?? "")
    return ok({
      events: ctx.inbox?.list({ limit: Number(req.limit ?? 100), offset: Number(req.offset ?? 0), status }) ?? [],
      total: ctx.inbox?.count({ status }) ?? 0,
      schedules: ctx.inbox?.schedules() ?? [],
      counts: ctx.inbox?.counts() ?? {},
    })
  }

  if (cmd === "worker run") {
    if (typeof ctx.inboxWorker?.runOnce !== "function") return fail("worker-unavailable", "Worker 不在当前服务里")
    const r = await ctx.inboxWorker.runOnce()
    return ok(r)
  }

  if (["route", "router", "inspect"].includes(cmd)) {
    const r = typeof ctx.router === "function" ? await ctx.router() : await routerOnce(ctx, { force: true })
    if (!r.ok) return fail("router-failed", r.error || "router agent 投递失败")
    return ok(r)
  }

  // 手动催一轮候选处理；自动定时接单已移除，调用方通常是router agent。

  // run：扫描一轮可接工单，逐条投 router（不再直接派会话）。--dry-run 只打印计划。


  if (cmd === "stop") {
    // 审计（2026-12-11 服务被 stop 干净退出查不到调用方）：谁在什么时候叫停的，进日志。
    ctx?.log?.(`收到 stop RPC：serve 进程 3s 后退出（pid=${process.pid}，调用方=${String(req?.rpcClient ?? "未知")}）`)
    // 先回响应，再收口退出。close 会清定时器/worker/http 与 pid/port 文件；
    // serve 进程（FOREMAN_SERVE 标记，cmdServe 设置）收口完成后自行退出——
    // 测试/库调用没有这个标记，只 close 不退进程。
    setTimeout(() => ctx.close?.().catch(() => {}), 10)
    const exitAt = setTimeout(() => {
      if (process.env.FOREMAN_SERVE === "1") process.exit(0)
    }, 3000)
    exitAt.unref?.()
    return ok({ stopping: true, pid: process.pid })
  }

  return fail("unknown_cmd", `未知命令：${cmd || "(空)"}`)
}

export { pingOnce }
