// zcode 驱动层：foreman 不碰 ZCode 内部实现，一律把活儿派给 herdr 窗格里常驻的 zcode TUI。
//
// 每个会话 = 一个 herdr workspace（pane 跑 TUI），人可以在 herdr 里围观/插手/批权限；服务重启
// 会话不丢。提交用 `pane run`（原子粘贴文本+回车），状态机（working/idle/blocked/done）来自
// herdr-zcode 插件的 hooks 上报（`pane report-agent`），回复靠 `pane read` 读终端快照。
//
// 已知坑（本机实测，2026-11）：
// - npm 启动器 bin/zcode.js 在 herdr PTY 里会把 TUI 卡死在「正在启动 ZCode…」（裸 runtime
//   正常），所以直接 `node <vendor>/zcode.cjs` 启动；桌面版 cjs 离开自己的目录跑不了，只有
//   npm 包的 vendor cjs 可用。
// - herdr 不注入 HERDR_* 环境变量，得在启动命令里自己带上；TUI 冷启动不带 ZCODE_SESSION_ID
//   会卡在 splash，启动命令里塞一个随机占位 id 即可绕开（runtime 自己生成真 id 落库）。
// - herdr 0.9.5 的检测清单没有 zcode，`agent prompt` 不认 pane（agent_not_ready），所以提交
//   一律走 pane 级命令；agent identity（状态显示/列表）由驱动先手动 report-agent 注册，
//   herdr-zcode 插件随后的上报才接得上（source 必须先持有 pane）。且 TUI 启动期间绝不能对
//   已注册 pane 轮询 agent get——会打断 TUI（splash 卡死），顺序必须是：主屏 → 注册 → 轮询。
//
// prompt 一律走 argv（90KB 上限，Linux 单参数 128KB）；超长写临时文件，正文换成一句指路的
// 话（TUI agent 自己有文件工具，读绝对路径即可）。
// 会话账本 zcode-sessions.json：名字 / 伪 id / convId 三方互查，服务重启后 watch 轮询仍能解
// 析旧会话。convId = paneId（稳定句柄）；sessionId 从 zcode 的 sqlite 尽力回查。
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { exec, expandHome, extractJson, sleep } from "./util.mjs"
import { ZcTranscript, clampText } from "./zctranscript.mjs"
import { HerdrCoreClient, HerdrCoreError, normalizeFeedEvent } from "./herdrcore.mjs"

export class ZcodeError extends Error {
  constructor(message, extra = {}) {
    super(message)
    Object.assign(this, { code: "zcode_error" }, extra)
  }
}

// argv 单参数的保守上限：Linux MAX_ARG_STRLEN 是 128KB，留出余量。
const ARGV_PROMPT_MAX = 90 * 1024

function isScriptPath(p) {
  return /\.(cjs|mjs|js)$/i.test(String(p ?? ""))
}

// 会话账本默认路径：stateFile 同目录（CLI 的 foreman sessions 与适配器共用同一推导）。
export function defaultLedgerPath(cfg = {}) {
  const stateFile = expandHome(String(cfg?.stateFile ?? "state.json"))
  return path.join(path.dirname(path.resolve(stateFile)), "zcode-sessions.json")
}

// bin 解析：显式配置（可为带空格的一条命令，如 `node /path/fake.cjs`）→ PATH 上的可执行 →
// 兜底裸名（让 run() 报 bin_missing，doctor 能透出可读原因）。
export function resolveCommandOnPath(binCfg = "", names = ["zcode"], { platform = process.platform, execPath = process.execPath, exists = (p) => fs.existsSync(p), pathEnv = process.env.PATH } = {}) {
  const raw = String(binCfg ?? "").trim()
  if (raw) {
    const parts = raw.split(/\s+/)
    if (parts.length > 1) return { cmd: parts[0], baseArgs: parts.slice(1) }
    if (isScriptPath(raw)) return { cmd: execPath, baseArgs: [raw] }
    return { cmd: raw, baseArgs: [] }
  }
  const dirs = String(pathEnv ?? "").split(path.delimiter).filter(Boolean)
  const winNames = platform === "win32" ? names.flatMap((n) => [`${n}.exe`, `${n}.cmd`, n]) : names
  for (const dir of dirs) {
    for (const name of winNames) {
      const p = path.join(dir, name)
      try {
        if (exists(p)) return { cmd: p, baseArgs: [] }
      } catch {}
    }
  }
  return { cmd: names[0], baseArgs: [] }
}

export function resolveZcodeCommand(binCfg = "", opts = {}) {
  return resolveCommandOnPath(binCfg, ["zcode"], opts)
}

export function resolveHerdrCommand(binCfg = "", opts = {}) {
  return resolveCommandOnPath(binCfg, ["herdr"], opts)
}

// pane 里真正跑的 runtime cjs：npm 启动器在 herdr PTY 里会卡死 TUI，必须绕过。
// 显式 tuiBin > 解析出的脚本本身（.cjs 直用）> npm 包内 vendor/zcode.cjs（PATH 上的 zcode 是
// 指向 bin/zcode.js 的无扩展名符号链接，realpath 后按包结构找 vendor）。都找不到就留裸命令，
// start() 会报可读错误。
export function resolveZcodeRuntimeCjs(tuiBinCfg = "", zcodeCmd = { cmd: "", baseArgs: [] }, { execPath = process.execPath, exists = (p) => fs.existsSync(p) } = {}) {
  const explicit = String(tuiBinCfg ?? "").trim()
  if (explicit) {
    const parts = explicit.split(/\s+/)
    if (parts.length > 1) return { cmd: parts[0], baseArgs: parts.slice(1) }
    if (isScriptPath(explicit)) return { cmd: execPath, baseArgs: [explicit] }
    return { cmd: explicit, baseArgs: [] }
  }
  // 候选脚本：baseArgs 里的脚本，或命令本身（realpath——npm 全局 bin 是无扩展名符号链接）。
  let script = String(zcodeCmd.baseArgs?.[0] ?? "")
  if (!script) {
    try {
      const real = fs.realpathSync(String(zcodeCmd.cmd ?? ""))
      if (isScriptPath(real)) script = real
    } catch {}
  }
  if (script && /\.cjs$/i.test(script)) return { cmd: zcodeCmd.cmd, baseArgs: [script] }
  if (script && isScriptPath(script)) {
    // npm 启动器形如 <pkg>/bin/zcode.js → 同包 vendor/zcode.cjs。
    const pkg = script.replace(/[\\/]+bin[\\/]+[^\\/]+\.js$/i, "")
    if (pkg !== script) {
      const vendor = path.join(pkg, "vendor", "zcode.cjs")
      if (exists(vendor)) return { cmd: execPath, baseArgs: [vendor] }
    }
    // 其他脚本按启动器用（测试的 fake 就是这种）。
    return { cmd: zcodeCmd.cmd, baseArgs: [script] }
  }
  return { cmd: String(zcodeCmd.cmd || "zcode"), baseArgs: zcodeCmd.baseArgs ?? [] }
}

// herdr pane 里进程输出 JSON；pane run / send-keys 这类可能没有——尽力解析。
function tryJson(text) {
  try {
    return extractJson(text)
  } catch {
    return null
  }
}

function shQuote(s) {
  return `'${String(s ?? "").replace(/'/g, `'\\''`)}'`
}

// ---- 账本：名字 / 伪 id / convId / sessionId 互查，重启后仍可解析 ----
export class ZcodeLedger {
  constructor(ledgerFile, log = () => {}) {
    this.file = ledgerFile
    this.log = log
    this.data = { version: 1, sessions: {}, aliases: {} }
    if (ledgerFile && fs.existsSync(ledgerFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(ledgerFile, "utf8"))
        if (parsed && typeof parsed === "object") {
          this.data = { version: 1, sessions: parsed.sessions ?? {}, aliases: parsed.aliases ?? {} }
        }
      } catch (e) {
        this.log(`zcode 账本读不回（当新账本用）：${e.message}`)
      }
    }
  }

  save() {
    if (!this.file) return
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data))
    fs.renameSync(tmp, this.file)
  }

  put(entry, aliases = []) {
    for (const a of [entry.key, entry.name, entry.convId, entry.sessionId, ...aliases]) {
      const k = String(a ?? "").trim()
      if (k) this.data.aliases[k] = entry.key
    }
    this.data.sessions[entry.key] = entry
    this.save()
  }

  // 纯查：名字 / 伪 id / convId / sessionId 任一别名。查不到就是查不到。
  resolve(target) {
    const t = String(target ?? "").trim()
    if (!t) return null
    const key = this.data.aliases[t]
    return key ? this.data.sessions[key] ?? null : null
  }

  // 续说兜底：账本里没有但长得像 zcode 会话 id（sess_*）的，就地建档继续用。
  targetForResume(target) {
    const entry = this.resolve(target)
    if (!entry) {
      const t = String(target ?? "").trim()
      if (/^sess_/.test(t)) {
        const made = { key: t, name: t, sessionId: t, convId: t, cwd: "", status: "done", lastReply: "", updatedAt: Date.now() }
        this.put(made)
        return made
      }
      throw new ZcodeError(`zcode 账本里没有会话：${target}（可能从没派过，或账本被清了）`, { code: "session_missing", target: t })
    }
    // 会话轮换（-1→-2）后旧 convId/伪 id 的别名还指着旧条目：按名字改跟最新一代，
    // 调用方拿缓存的旧 convId steer/queue 不再打在死 pane 上（2026-12-09 路由痛点：猜后缀必失败）。
    const newest = this.newestByName(entry.name)
    return newest && newest.key !== entry.key ? newest : entry
  }

  // 同名条目里 updatedAt 最新的那代（名字跨轮换稳定，convId/伪 id 每代都变）。
  newestByName(name) {
    const t = String(name ?? "").trim()
    if (!t) return null
    let best = null
    for (const e of Object.values(this.data.sessions)) {
      if (String(e?.name ?? "") !== t) continue
      if (!best || Number(e?.updatedAt ?? 0) > Number(best.updatedAt ?? 0)) best = e
    }
    return best
  }

  entry(target) {
    const entry = this.resolve(target)
    if (!entry) throw new ZcodeError(`zcode 账本里没有会话：${target}（可能从没派过，或账本被清了）`, { code: "session_missing", target: String(target ?? "") })
    return entry
  }

  // 每轮对话留痕（user prompt 摘要 + assistant 回复），控制台 Chat 页用——
  // 只留最近 40 轮，防长会话把账本撑爆。
  recordTurn(entry, { reply = "", prompt = "", status = "done", error = "" } = {}) {
    entry.status = status
    entry.lastReply = String(reply ?? "")
    entry.error = String(error ?? "")
    entry.updatedAt = Date.now()
    if (!Array.isArray(entry.messages)) entry.messages = []
    if (prompt) {
      entry.messages.push({ role: "user", text: String(prompt).slice(0, 500), at: entry.updatedAt })
    }
    if (reply) {
      entry.messages.push({ role: "assistant", text: String(reply).slice(-4000), at: entry.updatedAt })
    } else if (status === "error" && error) {
      entry.messages.push({ role: "assistant", text: `（这一轮失败：${String(error).slice(0, 300)}）`, at: entry.updatedAt })
    }
    if (entry.messages.length > 80) entry.messages = entry.messages.slice(-80)
    entry.pid = 0
    this.save()
  }

  adoptSessionId(entry, sessionId) {
    if (sessionId && sessionId !== entry.sessionId) {
      entry.sessionId = sessionId
      this.data.aliases[sessionId] = entry.key
    }
  }

  remove(entry) {
    for (const [alias, key] of Object.entries(this.data.aliases)) {
      if (key === entry.key) delete this.data.aliases[alias]
    }
    delete this.data.sessions[entry.key]
    this.save()
  }
}

// ---- 派活骨架：每会话一条执行链 + status/info/waitFinished 形状 ----
// 同一会话的多轮严格串行：上一轮没跑完时 steer/notify 排队（私有方法不能跨类继承，用模块函数）。
function enqueueChain(chains, key, fn) {
  const prev = chains.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  chains.set(key, next.catch(() => {}))
  return next
}

class ZcodeDriverBase {
  constructor({ ledger, log = () => {} } = {}) {
    this.log = log
    this.ledger = new ZcodeLedger(ledger, log)
    this.ledgerFile = ledger
    // 阻塞跑首轮/续跑中的会话（并发轮询得看得到它在跑）。
    this.blocking = new Set()
    // 已排队还没提交进 TUI 的后台轮（resumeBackground/openNew 同步标记，补 isRunning 的空窗）。
    this.queued = new Set()
    // 每会话一条执行链：同一会话的多轮严格串行（上一轮没跑完时 steer/notify 排队）。
    this.chains = new Map()
    // 后台 exec 探活缓存：paneId → { at, active }（工单 #12，见 #backgroundProbe）。
    this.bgProbes = new Map()
    // 空闲退进程定时器：key → timer（会话收工后 idleExitSeconds 到点退 TUI 进程，续说/归档时取消）。
    this.idleExitTimers = new Map()
    // zcode 会话库只读源：轮次状态权威（2026-12-10 真值改造，见 isRunning/#turnState 注释）。
    this.zc = new ZcTranscript({})
    this.adopted = new Map() // 保守认领缓存：entry.key → sessionId
    this.seq = 0
  }

  markRunning(entry) {
    this.cancelIdleExit?.(entry.key)
    entry.status = "running"
    entry.updatedAt = Date.now()
    this.ledger.put(entry)
  }

  // 取消某会话的空闲退进程定时器（续说/归档时调；未启用定时器的载体无感）。
  cancelIdleExit(key) {
    const t = this.idleExitTimers?.get?.(key)
    if (t) {
      clearTimeout(t)
      this.idleExitTimers.delete(key)
    }
  }

  // 统一的 status 形状（service.mjs 的 judgePoll 指纹全压在这些字段上）。
  statusShape(entry, running) {
    const reply = String(entry.lastReply ?? "")
    return {
      name: entry.name,
      streaming: running,
      finished: !running,
      chars: reply.length,
      head: reply.slice(0, 200),
      tail: reply.slice(-200),
      status: running ? "running" : entry.status === "error" ? "error" : "finished",
      error: String(entry.error ?? ""),
      reply: { finished: !running },
    }
  }

  // 任意会话历史（2026-12-12 researcher 会话分析用）：账本名/伪 id/convId/sess_ id 任一解析，
  // 直读 zcode 会话库全量转录拼成可读文本——文本全留、工具只留名字与状态、推理块跳过，
  // 整篇 clampText 限长（默认前后各 3 万字）。读不到/解析不出返回 ok:false，调用方透传。
  async history(target, { maxChars = 60000 } = {}) {
    const entry = this.ledger.resolve(target)
    let sid = String(entry?.sessionId ?? "").trim()
    if (!sid && /^sess_[\w-]+$/.test(String(target ?? "").trim())) {
      sid = String(target).trim()
    }
    // 账本条目缺 sessionId（重启后的新会话常态）：目录 + 打开时间窗回查 zcode 会话库。
    if (!sid && entry?.cwd) {
      sid = await this.zc
        .resolveSessionId({ directory: entry.cwd, sinceMs: Number(entry.updatedAt ?? 0) })
        .catch(() => "")
    }
    if (!sid || !/^sess_[\w-]+$/.test(sid)) {
      return { ok: false, error: "not-found", message: `解析不出会话：${target}（用账本会话名或 sess_ 开头的会话 id）` }
    }
    const { messages, parts } = await this.zc.tail(sid, { sinceMs: 0 })
    if (!messages.length && !parts.length) {
      return { ok: false, error: "empty", message: `该会话在 zcode 会话库里没有记录：${sid}` }
    }
    const roleOf = new Map(messages.map((m) => [m.id, m.role]))
    const lines = []
    let lastMid = ""
    for (const p of parts) {
      if (p.messageId !== lastMid) {
        lastMid = p.messageId
        const time = new Date(Number(p.timeCreated) || 0).toISOString().slice(5, 16).replace("T", " ")
        lines.push(`\n──[${time} ${roleOf.get(p.messageId) ?? "?"}]──`)
      }
      if (p.type === "text") lines.push(p.text)
      else if (p.type === "tool") lines.push(`[工具 ${p.tool} · ${p.status}]`)
      // reasoning / step-start / step-finish：不进转录（结论分析不看内心戏）
    }
    const full = lines.join("\n")
    const half = Math.max(1000, Math.floor(Number(maxChars) / 2))
    const transcript = clampText(full, { head: half, tail: half })
    return { ok: true, session: sid, messages: messages.length, chars: full.length, truncated: full.length > transcript.length, transcript }
  }

  async info(target) {
    const entry = this.ledger.entry(target)
    const messages = Array.isArray(entry.messages)
      ? entry.messages
      : [{ role: "assistant", text: String(entry.lastReply ?? ""), finished: true }]
    return {
      name: entry.name,
      messages,
      running: await this.isRunning(entry),
      lastReply: String(entry.lastReply ?? ""),
      sessionId: entry.sessionId || "",
      status: entry.status,
    }
  }

  // waitFinished：后台轮的收尾兜底——盯到 finished 或超时（与 dwsdrv 同名同语义）。
  async waitFinished(name, { timeoutMs, pollMs = 20000, onTick } = {}) {
    const started = Date.now()
    let last = null
    while (Date.now() - started < timeoutMs) {
      last = await this.status(name).catch(() => last)
      onTick?.(last)
      if (last?.reply?.finished) return last
      await sleep(pollMs)
    }
    return last
  }
}

// ---- herdr 驱动：zcode TUI 常驻 herdr pane，pane run 投递、插件上报状态机 ----
const HERDR_SOURCE = "herdr-zcode"
const HERDR_AGENT = "zcode"
// 无项目兜底目录：没带 repo 的会话（router、全局编排、定时类）一律落这里，不跟 foreman 进程 cwd。
// 可用 zcode.fallbackDir 覆盖。
export const NO_PROJECT_DIR = expandHome("~/Documents/workspace/no-project")
// TUI 就绪等待 / 首轮接管等待 / 阻塞轮总超时（1 小时）。
const READY_TIMEOUT_MS = 45000
const STALL_TIMEOUT_MS = 20000
const TURN_TIMEOUT_MS = 3600000
const POLL_MS = 2000
// 屏幕上的「正在干活」迹象：braille spinner、模型响应中、计时表盘（随耗时走完整个钟面，
// 只认 🕐 会在 26 分钟时表盘走到 🕆 被误判收工——2026-12-09 验收会话假收工事故）、
// thinking 指示、steer 等待横幅、打断提示（TUI 干活时常驻 viewport）。
const WORKING_SCREEN_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|processing model response|esc to interrupt|[\u{1F550}-\u{1F567}]|Thinking · active|waiting for the next model step|Steering current turn/u
// TUI 空闲页脚签名（与 #waitReady 的主屏签名同源）。
const IDLE_FOOTER_RE = /◈ .+ ─ ◉ /
// 出生画面：刚起还没跑出任何 token（footer 带 session 0 tokens）。它长得和 idle 一模一样，
// 但不是收工——首条 prompt 还没跑出结果，判收工会把出生画面当最终回复投出去
//（2026-12-09 researcher-1030 事故：路由误判死亡重派，两个调研会话双跑互踩）。
const BIRTH_SCREEN_RE = /session 0 tokens/

const HERDR_ERRORS = {
  bin_missing: "找不到 herdr 可执行文件（可配 herdr.bin；brew install herdr）",
  herdr_server_down: "herdr server 没在跑（跑一次 `herdr server` 或 foreman doctor --start 会自动拉起）",
  herdr_not_ready: "zcode TUI 没能在 herdr pane 里就绪（检查 herdr-zcode 插件是否装好：~/.zcode/cli/setting.json 的 plugins.dirs）",
  agent_blocked: "zcode 卡在阻塞态（权限确认/子会话审批等待）——pane run 的输入会被静默吞掉；去 pane 上解除阻塞，或用 /clear 轮换 Router 会话/重派该会话",
  agent_stalled: "prompt 提交后 zcode 没有开始干活（插件没上报 working；检查 herdr-zcode 插件）",
  agent_gone: "会话的 herdr pane 上已经没有 agent（TUI 进程退了，pane 剩个空 shell）——继续投递只会把消息当 shell 命令敲进去；用 /clear 轮换 Router 会话或重派该会话",
}

export class ZcodeHerdrDriver extends ZcodeDriverBase {
  #coreFallbackAt = 0
  #agentCache = new Map() // pane_id → {status, seq, at}：herdr socket 事件推送维护的插件真值缓存
  #statusChangeCb = null
  // pane 进程退出回调（watcher 生命周期闭环）：pane.closed 事件与服务主动空闲退进程都走这里。
  #paneGoneCb = null
  #deadPanes = new Set() // feed 订阅时被 server 判「not found」的 pane：剪出订阅清单

  constructor({ bin = "", herdrBin = "", tuiBin = "", ledger, mode = "yolo", fallbackDir = "", socketPath = "", cleanEnv = false, idleExitSeconds = 120, routerIdleExitSeconds = 7200, log = () => {} } = {}) {
    super({ ledger, log })
    this.herdr = resolveHerdrCommand(herdrBin)
    this.zcode = resolveZcodeCommand(bin)
    this.runtime = resolveZcodeRuntimeCjs(tuiBin, this.zcode)
    // herdr server socket 客户端（feat/herdr-core）：热路径（状态/读屏/提交）优先走 socket，
    // 不可用自动回落 CLI。冷路径（workspace create/启动注入/archive/doctor）仍走 CLI。
    // 显式配置才启用（只认 zcode.socketPath；不看 HERDR_SOCKET_PATH 环境变量——foreman 自己
    // 也常跑在 herdr pane 里，环境带着注入的 socket，会劫持测试与嵌套场景）。
    // 未启用时 this.core = null，全部热路径直接走 CLI。
    this.core = String(socketPath ?? "").trim()
      ? new HerdrCoreClient({ socketPath, log: (...a) => this.log?.(...a) })
      : null
    this.#coreFallbackAt = 0
    // 事件 feed（feat/herdr-core 阶段二）：agent 状态变化实时推缓存 + 触发回调（service 用它即时唤醒 watch）。
    // 懒启动：等 onAgentStatusChange 挂回调时才连 feed——CLI 这类短命进程建适配器后不会留常驻 socket。
    // 权限模式拼进 TUI 启动命令（--mode 是「本次启动生效」旗标，不动 zcode 全局设置）。
    this.mode = String(mode ?? "").trim() || "yolo"
    // env -i 白名单起 TUI（配置 zcode.cleanEnv=true 全局生效；单会话可用 openNew 的 cleanEnv 覆盖）。
    this.cleanEnv = cleanEnv === true
    // 没带 repo 的会话落这个目录（无项目目录）。绝不兜底进程自己的 cwd——foreman 服务
    // 跑在哪个仓库，新会话就被拖进哪个仓库（2026-11-26 win-ai-stack 工单跑到 doubao-bot 的根因）。
    this.fallbackDir = String(fallbackDir ?? "").trim() || NO_PROJECT_DIR
    this.reportSeq = 0
    // 后台轮的轮询定时器：key → timer，archive 时清。
    this.pollers = new Map()
    // 屏幕兜底判收工的连续 idle 计数：key → streak，finish/archive 时清。
    this.idleStreak = new Map()
    // 空闲退进程（会话收工后保内存，2026-12-17 用户令）：会话完成后 idleExitSeconds 秒退 pane 里的
    // zcode TUI 进程（SIGTERM）；herdr workspace/pane、账本条目、zcode 会话库都不动，会话历史仍可读，
    // 后续消息来了在原 pane 里 --resume <sessionId> 重新拉起 TUI。0 = 关（永远不退）。
    const idleNum = Number(idleExitSeconds)
    this.idleExitMs = Number.isFinite(idleNum) && idleNum >= 0 ? Math.round(idleNum * 1000) : 120000
    // Router 会话另算：要随时接消息，空闲退进程时限默认 2 小时（zcode.routerIdleExitSeconds）。
    const routerIdleNum = Number(routerIdleExitSeconds)
    this.routerIdleExitMs = Number.isFinite(routerIdleNum) && routerIdleNum >= 0 ? Math.round(routerIdleNum * 1000) : 7200000
    this.relaunching = new Map() // key → Promise：并发续说只重新拉起一次 TUI
  }

  #nextSeq() {
    this.reportSeq += 1
    return `${Date.now()}${String(this.reportSeq).padStart(4, "0")}`
  }

  classify(code, message = "") {
    const m = String(message ?? "")
    if (code === "ENOENT") return "bin_missing"
    if (code === "timeout") return "herdr_timeout"
    if (/server is not running|could not connect|No such file or directory.*\.sock|connection refused/i.test(m)) return "herdr_server_down"
    if (/agent_blocked/i.test(m)) return "agent_blocked"
    if (/agent_not_found|agent target .*(not found|不存在)|pane_not_found|no such pane/i.test(m)) return "agent_gone"
    return "herdr_error"
  }

  #fail(args, e) {
    const code = this.classify(e?.code, `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`)
    const blob = String(e?.stderr || e?.stdout || e?.message || "").trim()
    throw new ZcodeError(HERDR_ERRORS[code] || `herdr ${(args?.[0] ?? "")} 失败：${blob.slice(-800)}`, { code: code === "herdr_timeout" ? "zcode_timeout" : code })
  }

  // herdr CLI 出口：默认按 JSON 解析；lenient=true 时容许非 JSON 输出。
  async #h(args, { timeout = 120000, lenient = false } = {}) {
    let r
    try {
      r = await exec(this.herdr.cmd, [...this.herdr.baseArgs, ...args], { timeout })
    } catch (e) {
      this.#fail(args, e)
    }
    if (lenient) return tryJson(r.stdout)
    const parsed = tryJson(r.stdout)
    if (!parsed) {
      throw new ZcodeError(`herdr ${(args[0] ?? "")} 输出不是 JSON：${r.stdout.slice(-400)}`, { args })
    }
    if (parsed.error) {
      const code = this.classify("", `${parsed.error.code ?? ""} ${parsed.error.message ?? ""}`)
      throw new ZcodeError(HERDR_ERRORS[code] || `herdr ${(args[0] ?? "")} 失败：${String(parsed.error.message ?? "").slice(-400)}`, { code: code === "herdr_error" ? "zcode_error" : code })
    }
    return parsed
  }

  async #json(args, opts) {
    return this.#h(args, opts)
  }

  // workspace create 的 JSON 落在 .result 下；抽取常用句柄。
  #handles(parsed) {
    const r = parsed?.result ?? parsed ?? {}
    return { workspaceId: r.workspace?.workspace_id ?? "", paneId: r.root_pane?.pane_id ?? "" }
  }

  // pane 里的启动命令：env 前缀带上 HERDR_* 与占位 session id（绕开 TUI 冷启动卡死），再接 runtime
  // 和权限模式（默认 yolo，无人值守跑满全程，不让 TUI 停下来等权限确认）。
  // cleanEnv：env -i 白名单起 TUI——只带 HOME/PATH/TERM/LANG 等必需项。herdr server 由用户
  // shell 拉起时 pane 会整包继承 profile 环境变量（AGENTSCOPE_MYSQL_URL 指真实 SIT 库、
  // WINAI_FILE_* 等），全量测试被污染（2026-12-09 验收「家族 B」噪声源，#21）。
  #launchCommand(paneId, tuiLog = "", { cleanEnv = false, resume = "" } = {}) {
    const resumeId = String(resume ?? "").trim()
    const argv = [
      "env",
      ...(cleanEnv
        ? [
            "-i",
            `HOME=${shQuote(os.homedir())}`,
            "PATH=/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "TERM=xterm-256color",
            "LANG=en_US.UTF-8",
          ]
        : []),
      "HERDR_ENV=1",
      `HERDR_BIN_PATH=${this.herdr.cmd}`,
      `HERDR_PANE_ID=${paneId}`,
      `ZCODE_SESSION_ID=sess_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
      ...(tuiLog ? [`ZCODE_TUI_RUNTIME_LOG=${shQuote(tuiLog)}`] : []),
      ...[this.runtime.cmd, ...this.runtime.baseArgs].map(shQuote),
      "--mode",
      shQuote(this.mode),
      ...(/^sess_[\w-]+$/.test(resumeId) ? ["--resume", shQuote(resumeId)] : []),
    ]
    const line = argv.join(" ")
    this.log(`herdr 启动命令：${line}`)
    return line
  }

  // 驱动先手动上报一次，让 herdr-zcode 这个 source 持有 pane；插件随后的上报才接得上。
  async #registerAgent(paneId) {
    try {
      await this.#h(["pane", "report-agent", paneId, "--source", HERDR_SOURCE, "--agent", HERDR_AGENT, "--state", "unknown", "--seq", this.#nextSeq()], { lenient: true, timeout: 30000 })
    } catch {}
  }

  // TUI 就绪：只轮询 pane read 等主屏签名（输入框提示语或状态页脚——recent 窗口在屏幕底部，
  // 顶部标题框够不着）。注意此时绝不能碰 agent get / report-agent——pane 还没注册成 agent 时
  // 这些是纯读（安全）；一旦先注册再轮询，herdr 对已注册 pane 的检测会打断正在启动的 TUI
  // （实测 splash 卡死，2026-11）。所以顺序必须是：主屏 → 注册。
  async #waitReady(paneId, { timeoutMs = READY_TIMEOUT_MS } = {}) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const raw = await this.#readPane(paneId, 12).catch(() => "")
      const text = ZcodeHerdrDriver.#plainText(raw)
      // 只看末尾几行：重启 TUI 时旧屏页脚还在滚屏里，整屏匹配会把启动画面当就绪（2026-12-17 丢失消息）；
      // 启动画面（正在启动 ZCode… / 按 Ctrl+C 取消）显式不算就绪。
      const tail = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(-5).join("\n")
      const splash = /正在启动\s*ZCode|按\s*Ctrl\+C\s*取消|ZCode\s*启动中/i.test(tail)
      if (!splash && /Ask a task about this|◈ .+ ─ ◉ /i.test(tail)) return
      await sleep(1500)
    }
    throw new ZcodeError(HERDR_ERRORS.herdr_not_ready, { code: "herdr_not_ready" })
  }

  // agent 状态 + 状态迁移序号（插件每次 idle/working/blocked 迁移都会推高 seq，做完成判定用）。
  // 优先走 herdr socket（feat/herdr-core）；socket 不可用回落 CLI，server 的真实答案（如
  // agent_not_found）照原样上抛，不因降级改变语义。
  async #agentState(paneId) {
    const cached = this.#agentCache.get(paneId)
    if (cached && cached.seq > 0) return { status: cached.status, seq: cached.seq }
    if (this.core) {
      try {
        const got = await this.core.agentGet(paneId)
        if (!got) return { status: "", seq: 0 }
        const mapped = { status: String(got.agent_status ?? ""), seq: Number(got.state_change_seq ?? 0) }
        this.#agentCache.set(paneId, { status: mapped.status, seq: mapped.seq, at: Date.now() })
        return mapped
      } catch (e) {
        if (!(e instanceof HerdrCoreError && e.code === "herdr_core_unavailable")) {
          throw e
        }
        this.#logCoreFallback(`agent get：${e.message}`)
      }
    }
    const parsed = await this.#json(["agent", "get", paneId], { timeout: 30000 })
    const a = parsed?.result?.agent ?? {}
    return { status: String(a.agent_status ?? ""), seq: Number(a.state_change_seq ?? 0) }
  }

  // herdr 事件 feed：pane.agent_status_changed 推送 → 更新 #agentCache + 触发回调。
  #startFeed() {
    this.core.ensureEventFeed({
      subscriptions: () => this.#feedSubsFor(),
      onError: (e) => {
        // 订阅清单里有死 pane（server 判 not found 整单拒绝）：剪枝并立即免退避重试
        const m = /pane (\S+) not found/i.exec(String(e.message ?? ""))
        if (m) {
          this.#deadPanes.add(m[1])
          this.#logCoreFallback(`feed 订阅剪除死 pane：${m[1]}`)
          return true
        }
        return false
      },
      onEvent: (e) => {
        const { type, paneId, status, seq } = normalizeFeedEvent(e)
        if (!paneId) return
        if (type === "pane.closed") {
          this.#agentCache.delete(paneId)
          try {
            this.#paneGoneCb?.(paneId, { reason: "pane-closed" })
          } catch {}
          return
        }
        const entry = { status, seq, at: Date.now() }
        this.#agentCache.set(paneId, entry)
        try {
          this.#statusChangeCb?.({ paneId, status: entry.status, seq: entry.seq })
        } catch {}
      },
      onRecover: () => {
        // 重连/重订阅成功：断线期间的变化可能漏收，清缓存让下一轮 poll 用 agent list 对账
        this.#agentCache.clear()
      },
    })
  }

  // 订阅清单：agent 状态按 pane 订阅（server 不收全局通配，缺 pane_id 直接 invalid_request），
  // pane.closed 可全局收（清缓存用）。
  #feedSubsFor() {
    const ids = Object.values(this.ledger.data.sessions)
      .map((e) => String(e.paneId ?? "").trim())
      .filter((id) => id && !this.#deadPanes.has(id))
    return [
      ...ids.map((id) => ({ type: "pane.agent_status_changed", pane_id: id })),
      { type: "pane.closed" },
    ]
  }

  // 新 pane 建立后刷新订阅清单：踢掉当前 feed 连接，重连循环立即用新清单重订阅（亚秒级）。
  #refreshFeedSubs() {
    const feed = this.core?.feed
    if (!feed) return
    this.#deadPanes.clear()
    feed.subscriptions = this.#feedSubsFor()
    try {
      feed.sock?.destroy()
    } catch {}
  }

  // 注册 agent 状态变化回调（socket 事件推送驱动；未启用 socket 时不会被调用）。
  // 常驻服务启动时挂这个回调，事件 feed 就在此刻启动（幂等）。
  onAgentStatusChange(cb) {
    this.#statusChangeCb = cb
    if (this.core && !this.core.feed) this.#startFeed()
  }

  // 注册 pane 进程退出回调（watcher 生命周期闭环）：pane.closed 事件推送与服务主动空闲退进程
  // 都会调它，参数 (paneId, { reason })。回调里做 watch.exit 入箱与监听行摘除（service 侧）。
  onPaneGone(cb) {
    this.#paneGoneCb = typeof cb === "function" ? cb : null
    if (this.core && !this.core.feed) this.#startFeed()
  }

  // socket 降级日志：一分钟最多一条，防止 server 挂掉时刷屏。
  #logCoreFallback(reason) {
    const now = Date.now()
    if (now - this.#coreFallbackAt < 60000) return
    this.#coreFallbackAt = now
    this.log?.(`herdr socket 不可用，回落 CLI（${reason}）`)
  }

  async #readPane(paneId, lines = 120) {
    if (this.core) {
      try {
        // pane.read 对「尚未注册 agent 的 pane」也可用（#waitReady 出生画面轮询依赖这一点），
        // 所以读屏不用 agent.read 而用 pane 级方法。
        const r = await this.core.call("pane.read", { pane_id: paneId, source: "recent", lines, format: "text" }, { timeoutMs: 30000 })
        return String(r?.read?.text ?? r?.text ?? "")
      } catch (e) {
        if (e instanceof HerdrCoreError && e.code === "herdr_core_unavailable") {
          this.#logCoreFallback(`pane read：${e.message}`)
        } else {
          throw e
        }
      }
    }
    const r = await exec(this.herdr.cmd, [...this.herdr.baseArgs, "pane", "read", paneId, "--source", "recent", "--lines", String(lines)], { timeout: 30000 })
    return String(r.stdout ?? "")
  }

  // 投递前验活（#submit 与 #resumeBackground 共用）：pane 上没有注册的 agent = TUI 进程退了
  // （2026-11-26 飞书无回复事故的根因），blocked = zcode 卡在权限确认/子会话审批等待，pane run
  // 的输入会被静默吞掉（2026-11-27 实测）。两种都同步抛给调用方：宁可让 router/worker 拿到
  // 明确失败走重试或重建，也不能「投递成功」地假成功。
  async #assertDeliverable(entry) {
    if (!entry.paneId) throw new ZcodeError(`会话 ${entry.name} 还没拿到 herdr pane（可能首轮还没建好），稍后再发`, { code: "zcode_error" })
    await this.#ensureTui(entry)
    const reg = await this.#agentState(entry.paneId)
    if (!reg.status && !reg.seq) throw new ZcodeError(HERDR_ERRORS.agent_gone, { code: "agent_gone" })
    if (reg.status === "blocked") {
      throw new ZcodeError(`${HERDR_ERRORS.agent_blocked}（pane ${entry.paneId} agent_status=blocked）`, { code: "agent_blocked" })
    }
  }

  // 提交 prompt：优先 herdr socket 的 agent.prompt（server 原子提交 + blocked 拒发内建），
  // 不可用回落 CLI pane run（原子「粘贴文本 + 回车」）。超长转临时文件让 agent 自己读。
  async #submit(entry, prompt) {
    await this.#ensureTui(entry)
    const text = String(prompt ?? "")
    let body = text
    let scratch = null
    if (Buffer.byteLength(text, "utf8") > ARGV_PROMPT_MAX) {
      scratch = path.join(os.tmpdir(), `foreman-zcode-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      fs.writeFileSync(scratch, text)
      // 指路文件：TUI 的 cwd 在 repo 里，绝对路径直读。
      body = `请先完整阅读文件 ${scratch} 中的全部指令，然后严格按其内容执行；完成后可以删除该文件。`
    }
    if (this.core) {
      try {
        await this.core.agentPrompt(entry.paneId, body, { timeoutMs: 60000 })
        if (scratch) entry.scratchFile = scratch
        return
      } catch (e) {
        if (e.code === "agent_blocked") {
          throw new ZcodeError(`${HERDR_ERRORS.agent_blocked}（pane ${entry.paneId} server 拒发）`, { code: "agent_blocked" })
        }
        if (e instanceof HerdrCoreError && e.code !== "herdr_core_unavailable") {
          // 「没有活跃命名 agent」有两种：TUI 真退了（agent_gone）或插件身份暂缺而 pane 活着
          // （2026-12-10 实测：serve 重启后路由 pane 的 agent.prompt 因此被拒）。用 CLI agent get
          // 复核：注册在 → 回落 pane run 照常投递；不在 → agent_gone。其余真实拒绝照原样上抛。
          if (/agent_not_found|not an active named agent|not found/i.test(String(e.message ?? ""))) {
            const reg = await this.#json(["agent", "get", entry.paneId], { timeout: 30000 }).catch(() => null)
            const a = reg?.result?.agent ?? {}
            if (!String(a.agent_status ?? "") && !Number(a.state_change_seq ?? 0)) {
              throw new ZcodeError(HERDR_ERRORS.agent_gone, { code: "agent_gone" })
            }
            this.#logCoreFallback(`submit：agent 身份暂缺，回落 pane run`)
          } else {
            throw e
          }
        } else {
          this.#logCoreFallback(`submit：${e.message}`)
        }
      }
    }
    await this.#assertDeliverable(entry)
    await this.#h(["pane", "run", entry.paneId, body], { lenient: true, timeout: 60000 })
    if (scratch) {
      // 不立刻删：agent 要读它；由轮次收尾时清理。
      entry.scratchFile = scratch
    }
  }

  #cleanupScratch(entry) {
    if (entry?.scratchFile) {
      try {
        fs.rmSync(entry.scratchFile, { force: true })
      } catch {}
      entry.scratchFile = undefined
    }
  }

  // ---- 会话收工后空闲退进程（保内存）----
  // 会话跑完后 TUI 进程常驻内存（herdr pane 里的 zcode TUI）；收工满 idleExitSeconds 后把它退掉：
  // 只 SIGTERM pane 里的 TUI 进程，herdr workspace/pane、账本条目、zcode 会话库都不动——
  // session 仍可读（session history/info 照旧），后续 steer/notify/send 来了在原 pane 里
  // --resume <sessionId> 重新拉起 TUI 续说。
  // 某会话的空闲退进程时限：router 会话用 routerIdleExitMs（默认 2 小时），其余用 idleExitMs（默认 120s）。
  #idleExitMsFor(entry) {
    const name = String(entry?.name ?? "")
    return /^foreman-router-/.test(name) ? this.routerIdleExitMs : this.idleExitMs
  }

  scheduleIdleExit(entry) {
    const idleMs = this.#idleExitMsFor(entry)
    if (!idleMs || !entry?.key || !entry?.paneId) return
    this.cancelIdleExit(entry.key)
    const t = setTimeout(() => {
      this.idleExitTimers.delete(entry.key)
      this.#exitIdleTui(entry).catch((e) => this.log(`zcode ${entry.name} 空闲退进程失败：${e.message}`))
    }, idleMs)
    t.unref?.() // 别让空闲定时器拖住进程退出
    this.idleExitTimers.set(entry.key, t)
  }

  async #exitIdleTui(entry) {
    // 到点再核一遍：条目还在、没在跑（期间被续说会 cancelIdleExit，这里兜底）、确实有 TUI 进程。
    const cur = this.ledger.resolve(entry.key)
    if (!cur || cur.key !== entry.key || !cur.paneId) return
    if (cur.status === "running" || this.blocking.has(cur.key) || this.queued.has(cur.key) || this.pollers.has(cur.key)) return
    const pids = await this.#tuiPids(cur.paneId)
    if (!pids.length) return // TUI 已经不在（退过了/被杀）
    let signaled = 0
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM")
        signaled += 1
      } catch {}
    }
    if (!signaled) return
    cur.tuiExited = true
    cur.tuiExitedAt = Date.now()
    this.ledger.save()
    this.log(`zcode ${cur.name} 空闲 ${Math.round(this.#idleExitMsFor(cur) / 1000)}s：退 TUI 进程（pid ${pids.join(",")}；herdr 工作区与账本保留，会话仍可读）`)
    // 服务主动退掉被监听的进程：与 pane 关闭走同一退出处理（service 侧推 watch.exit + 摘监听行）。
    try {
      this.#paneGoneCb?.(cur.paneId, { reason: "idle-exit" })
    } catch {}
  }

  // herdr 当前注册着 agent 的 pane 集合（TUI 进程还在）；读取失败返回 null（未知，不当已退出）。
  async livePaneIds() {
    if (this.core) {
      try {
        const agents = await this.core.agentList()
        return new Set((agents ?? []).map((a) => String(a.pane_id ?? "")).filter(Boolean))
      } catch (e) {
        if (!(e instanceof HerdrCoreError && e.code === "herdr_core_unavailable")) return null
      }
    }
    try {
      const parsed = await this.#json(["agent", "list"], { timeout: 15000 })
      return new Set((parsed?.result?.agents ?? []).map((a) => String(a.pane_id ?? "")).filter(Boolean))
    } catch {
      return null
    }
  }

  // pane 里的 TUI 进程 pid：herdr pane process-info 的 foreground_processes 里排除 shell 后的进程。
  async #tuiPids(paneId) {
    let parsed
    try {
      parsed = await this.#json(["pane", "process-info", "--pane", paneId], { timeout: 30000 })
    } catch {
      return []
    }
    const info = parsed?.result?.process_info ?? parsed?.process_info ?? {}
    const shellPid = Number(info.shell_pid ?? 0)
    const procs = Array.isArray(info.foreground_processes) ? info.foreground_processes : []
    const nonShell = procs.filter((p) => Number(p.pid) > 0 && Number(p.pid) !== shellPid)
    const scripts = [...(this.runtime.baseArgs ?? []), ...(this.zcode.baseArgs ?? [])].filter((a) => isScriptPath(a))
    const isTui = (p) => {
      const cmd = `${p.cmdline ?? ""} ${(p.argv ?? []).join(" ")}`
      return scripts.some((s) => cmd.includes(s)) || /zcode/i.test(cmd)
    }
    const picked = nonShell.filter(isTui)
    return [...new Set((picked.length ? picked : nonShell).map((p) => Number(p.pid)))]
  }

  // TUI 已按空闲退进程退出时，在原 herdr pane 里重新拉起（--resume 接回原会话）。
  async #ensureTui(entry) {
    if (!entry?.paneId || !entry.tuiExited) return
    const inflight = this.relaunching.get(entry.key)
    if (inflight) return inflight
    const p = this.#relaunchTui(entry).finally(() => this.relaunching.delete(entry.key))
    this.relaunching.set(entry.key, p)
    return p
  }

  async #relaunchTui(entry) {
    const tuiLog = path.join(path.dirname(this.ledger.file || "state.json"), `tui-${String(entry.paneId).replace(/[^A-Za-z0-9]/g, "_")}.log`)
    const cmd = this.#launchCommand(entry.paneId, tuiLog, { cleanEnv: this.cleanEnv === true, resume: entry.sessionId })
    await this.#h(["pane", "run", entry.paneId, cmd], { lenient: true, timeout: 60000 })
    await this.#waitReady(entry.paneId)
    await this.#registerAgent(entry.paneId)
    entry.tuiExited = false
    delete entry.tuiExitedAt
    this.ledger.save()
    this.log(`zcode ${entry.name} 重新拉起 TUI 进程（${entry.sessionId ? `--resume ${entry.sessionId}` : "无 sessionId，按默认续"}）`)
  }

  // 等一轮跑完：以插件的状态迁移序号为准——提交前记基线 seq，之后看到 idle/done 且 seq 高于
  // 基线即完成（快轮次不会漏）；blocked 立刻报错；seq 一直不动说明提交没被接管（插件没上报）。
  async #waitTurn(entry, { timeoutMs = TURN_TIMEOUT_MS, pollMs = POLL_MS } = {}) {
    const started = Date.now()
    const baseline = await this.#agentState(entry.paneId).then((s) => s.seq, () => 0)
    let sawWorking = false
    while (Date.now() - started < timeoutMs) {
      if (!this.ledger.resolve(entry.key)) return // 会话被 archive，别再等了
      let st = ""
      let seq = baseline
      try {
        ;({ status: st, seq } = await this.#agentState(entry.paneId))
      } catch (e) {
        if (e?.code === "agent_gone") throw e // pane 上的 agent 没了，这轮永远等不到结果
      }
      if (st === "working") sawWorking = true
      else if (st === "blocked") throw new ZcodeError(HERDR_ERRORS.agent_blocked, { code: "agent_blocked" })
      else if ((st === "idle" || st === "done") && seq > baseline) return
      else if ((st === "idle" || st === "done") && Date.now() - started > STALL_TIMEOUT_MS) {
        // 提交后状态机一直没动：prompt 没进 TUI 或插件没上报。
        throw new ZcodeError(sawWorking ? "zcode 这轮结束后没有新的状态上报（插件异常？）" : HERDR_ERRORS.agent_stalled, { code: "agent_stalled" })
      }
      await sleep(pollMs)
    }
    throw new ZcodeError(`zcode 这一轮跑超时了（${Math.round(timeoutMs / 60000)} 分钟，pane 还在跑可去 herdr 看）`, { code: "zcode_timeout" })
  }

  // zcode 的会话 id：从它的 sqlite 尽力回查（目录 + 建会话时间窗）。
  // 会话认领（带归属校验）：共享兜底目录里常有多条会话（判官/别的 router 也在开），
  // 纯「时间窗内最新」会抢别人的 id（2026-11-27 router 认领判官会话实测，转录确认连环误判）。
  // 选择顺序：① 现役 sessionId 仍在候选里（它确实还在本目录与时间窗内）→ 延续现役；
  // ② 候选里首条 user 消息与本次 open prompt 前缀吻合的那条 → 认领；
  // ③ 都对不上 → 保持现役（宁可不更新，也别指到别人家）。
  async #latestSessionId(entry, sinceMs, promptText = "") {
    const dir = entry?.cwd
    if (!dir) return entry?.sessionId ?? ""
    const dbPath = process.env.ZCODE_SESSION_DB_PATH || path.join(expandHome("~/.zcode"), "cli", "db", "db.sqlite")
    if (!fs.existsSync(dbPath)) return entry?.sessionId ?? ""
    // /tmp 与 /private/tmp 这类 symlink 要归一，否则对不上库里存的目录。
    let real = String(dir)
    try {
      real = fs.realpathSync(real)
    } catch {}
    const since = Number.isFinite(sinceMs) ? sinceMs - 60_000 : 0
    const esc = real.replace(/'/g, "''")
    const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim()
    const probe = norm(promptText).slice(0, 60)
    let ids = []
    try {
      const r = await exec("sqlite3", [dbPath, `SELECT id FROM session WHERE directory='${esc}' AND time_created>=${since} ORDER BY time_created DESC`], { timeout: 15000 })
      ids = String(r.stdout ?? "").split("\n").map((x) => x.trim()).filter(Boolean)
    } catch {
      return entry?.sessionId ?? ""
    }
    if (entry?.sessionId && ids.includes(entry.sessionId)) return entry.sessionId
    if (probe) {
      for (const id of ids) {
        const eq = id.replace(/'/g, "''")
        try {
          const r = await exec("sqlite3", [dbPath, `SELECT substr(replace(group_concat(CASE WHEN json_extract(p.data,'$.type')='text' THEN replace(json_extract(p.data,'$.text'), char(10), ' ') END, ' '), '  ', ' '), 1, 80) FROM message m LEFT JOIN part p ON p.message_id=m.id WHERE m.session_id='${eq}' AND json_extract(m.data,'$.role')='user' ORDER BY m.time_created LIMIT 1`], { timeout: 15000 })
          if (norm(r.stdout).startsWith(probe.slice(0, 60))) return id
        } catch {}
      }
    }
    return entry?.sessionId ?? ids[0] ?? ""
  }

  // 阻塞一轮：拿回复 → 回填账本。
  async #turnBlocking({ entry, prompt }) {
    this.markRunning(entry)
    this.blocking.add(entry.key)
    const startedAt = Date.now()
    try {
      await this.#submit(entry, prompt)
      await this.#waitTurn(entry)
      const text = await this.#readPane(entry.paneId, 120)
      this.ledger.adoptSessionId(entry, await this.#latestSessionId(entry, startedAt, prompt))
      this.ledger.recordTurn(entry, { reply: text.trim().slice(-4000), prompt })
      this.#cleanupScratch(entry)
      this.scheduleIdleExit(entry)
      return { response: entry.lastReply }
    } catch (e) {
      this.ledger.recordTurn(entry, { status: "error", error: e.message, prompt })
      this.#cleanupScratch(entry)
      throw e
    } finally {
      this.blocking.delete(entry.key)
    }
  }

  // 后台一轮：提交后起轮询，idle/done 时回填账本。
  async #turnBackground({ entry, prompt }) {
    this.markRunning(entry)
    const startedAt = Date.now()
    try {
      await this.#submit(entry, prompt)
    } catch (e) {
      this.ledger.recordTurn(entry, { status: "error", error: e.message, prompt })
      this.#cleanupScratch(entry)
      this.log(`zcode ${entry.name} 后台轮提交失败：${e.message}`)
      return
    }
    await this.#watchTurn(entry, { startedAt, prompt })
  }

  // 后台轮观察循环：盯到插件报 idle/done 读屏落账；agent_gone/blocked/超时立刻收尾。
  // 提交与观察分离：服务重启孤儿（上一进程的 poller 已死）用 reconcileOrphans 重新挂上它。
  async #watchTurn(entry, { startedAt = Date.now(), prompt = "" } = {}) {
    await new Promise((resolveBg) => {
      const finish = (error = "") => {
        this.#cleanupScratch(entry)
        this.pollers.delete(entry.key)
        this.idleStreak?.delete(entry.key)
        resolveBg()
        if (error) {
          this.ledger.recordTurn(entry, { status: "error", error, prompt })
          this.log(`zcode ${entry.name} 后台轮失败：${error}`)
        }
      }
      const captureAndFinish = async () => {
        try {
          const text = await this.#readPane(entry.paneId, 120)
          this.ledger.adoptSessionId(entry, await this.#latestSessionId(entry, startedAt, prompt))
          this.ledger.recordTurn(entry, { reply: text.trim().slice(-4000), prompt })
          this.scheduleIdleExit(entry)
        } catch (e) {
          this.ledger.recordTurn(entry, { status: "error", error: `这轮跑完了但读屏失败：${e.message}`, prompt })
        }
        finish()
      }
      const tick = async () => {
        if (!this.ledger.resolve(entry.key)) {
          finish()
          return
        }
        let st = ""
        try {
          ;({ status: st } = await this.#agentState(entry.paneId))
        } catch (e) {
          // agent 没了（TUI 退出）就永远等不到 idle：立刻落错收尾，别无限轮询。
          if (e?.code === "agent_gone") return finish(e.message)
        }
        if (st === "idle" || st === "done") {
          this.idleStreak?.delete(entry.key)
          await captureAndFinish()
        } else if (st === "blocked") {
          finish(HERDR_ERRORS.agent_blocked)
        } else if (Date.now() - startedAt > TURN_TIMEOUT_MS) {
          // 与阻塞轮同一个超时口径；pane 还在跑的话活儿不会丢，只是这轮不再跟。
          finish(`zcode 这一轮后台跟丢（超 ${Math.round(TURN_TIMEOUT_MS / 60000)} 分钟，pane 可还在跑，去 herdr 看）`)
        } else {
          // 插件漏报收工迁移的兜底（2026-12-09 审查/调研会话假黄灯）：状态还挂着 working，
          // 但屏幕页脚已是 idle 且没有任何 spinner/计时迹象——连续两个轮次都如此就按收工处理，
          // 不干等插件的状态上报。
          const screen = await this.#readPane(entry.paneId, 120).catch(() => "")
          const screenIdle = Boolean(screen) && IDLE_FOOTER_RE.test(screen) && !WORKING_SCREEN_RE.test(screen) && !BIRTH_SCREEN_RE.test(screen)
          const streak = screenIdle ? (this.idleStreak.get(entry.key) ?? 0) + 1 : 0
          this.idleStreak.set(entry.key, streak)
          if (screenIdle && streak >= 2) {
            this.idleStreak.delete(entry.key)
            await captureAndFinish()
            return
          }
          const t = setTimeout(tick, POLL_MS)
          t.unref?.() // 别让轮询定时器拖住进程退出
          this.pollers.set(entry.key, t)
        }
      }
      tick()
    })
  }

  // 服务重启孤儿对账：上一进程留下的 running 条目没有 poller 跟着——账本永远停在
  // running、lastReply 永远空，pollOnce 判不了收工、判了也没有结论可投（2026-12-09
  // 审查会话事故：重启杀 poller，审查干完了却永远通知不出去）。启动时对这类条目重新挂观察：
  // pane 已 idle 的当场读屏收尾，还在跑的重新跟上到收工。
  async reconcileOrphans() {
    const orphan = Object.values(this.ledger.data.sessions ?? {}).filter((entry) =>
      entry?.status === "running" && entry.paneId
      && !this.pollers.has(entry.key) && !this.blocking.has(entry.key) && !this.queued.has(entry.key)
    )
    for (const entry of orphan) {
      let st = ""
      try {
        ;({ status: st } = await this.#agentState(entry.paneId))
      } catch {
        continue
      }
      if (st === "idle" || st === "done") {
        try {
          const text = await this.#readPane(entry.paneId, 120)
          // 出生画面（0 tokens）不是收工结论：首条 prompt 还没跑出来，重新跟上后台轮
          if (BIRTH_SCREEN_RE.test(text)) {
            this.log(`zcode ${entry.name} 孤儿对账：出生画面（0 tokens）不算收工，重新跟上后台轮`)
          } else {
            this.ledger.adoptSessionId(entry, await this.#latestSessionId(entry, Date.now()))
            this.ledger.recordTurn(entry, { reply: text.trim().slice(-4000) })
            this.log(`zcode ${entry.name} 孤儿对账：pane 已收工，读屏落账（${text.trim().length} 字）`)
            continue
          }
        } catch (e) {
          this.ledger.recordTurn(entry, { status: "error", error: `孤儿对账读屏失败：${e.message}` })
          this.log(`zcode ${entry.name} 孤儿对账读屏失败：${e.message}`)
          continue
        }
      }
      // 还在跑/blocked：重新跟上（watchTurn 自己处理 blocked/超时收尾）。
      this.log(`zcode ${entry.name} 孤儿对账：重新跟上后台轮（pane ${st || "unknown"}）`)
      this.queued.add(entry.key)
      enqueueChain(this.chains, entry.key, async () => {
        await this.#watchTurn(entry, { startedAt: Date.now() })
      }).catch((e) => this.log(`zcode ${entry.name} 孤儿对账失败：${e.message}`)).finally(() => this.queued.delete(entry.key))
    }
    // 空闲退进程：上次进程留下的 done 会话如果 TUI 还挂着，也按同一口径到点退掉。
    for (const entry of Object.values(this.ledger.data.sessions ?? {})) {
      if (entry?.status === "done" && entry.paneId && !entry.tuiExited) this.scheduleIdleExit(entry)
    }
    return { reconciled: orphan.length }
  }

  // 新会话公共段：建 workspace → 起运行时 → 等主屏 → 注册 agent。返回账本条目。
  // cleanEnv（#21）：env -i 白名单起 TUI，掐断 herdr server 从用户 shell 继承的 profile 变量。
  // plainCwd：session open --cwd 的普通目录（reviewer/researcher/acceptance），跳过 git 工作区校验。
  async #provision({ name, repo = "", plainCwd = false, cleanEnv = false }) {
    // cwd 口径：repo 显式给 > 配置兜底目录 > 无项目目录常量。
    // 显式 repo 必须是已存在的 git 仓库/worktree（工单 #11）：显式给就信、不存在就 mkdir，
    // 会开出一条空目录会话，agent 在空目录里开工还不自知；所以缺 .git 直接报错指回 foreman ws add。
    // 只有无项目兜底目录与 plainCwd 普通目录才自动创建（herdr create 需要真实路径）。
    const explicit = String(repo ?? "").trim()
    const cwd = explicit || this.fallbackDir || NO_PROJECT_DIR
    if (explicit) {
      if (plainCwd) {
        fs.mkdirSync(cwd, { recursive: true })
      } else if (!fs.existsSync(cwd) || !fs.existsSync(path.join(cwd, ".git"))) {
        throw new ZcodeError(
          `repo 不是可用的 git 工作区：${cwd}（目录不存在或缺 .git，不自动创建）。工作区先 foreman ws add 创建，再把它返回的 worktree 绝对路径传进来；无项目的会话省略 repo 参数`,
          { code: "bad_repo" },
        )
      }
    } else {
      fs.mkdirSync(cwd, { recursive: true })
    }
    const parsed = await this.#json(["workspace", "create", "--cwd", cwd, "--label", String(name).slice(0, 60), "--no-focus", "--env", "ZCODE_DISABLE_UPDATE_CHECK=1"], { timeout: 60000 })
    const { workspaceId, paneId } = this.#handles(parsed)
    if (!paneId) throw new ZcodeError(`herdr workspace create 没返回 pane id：${JSON.stringify(parsed).slice(-300)}`)
    this.tuiLog = path.join(path.dirname(this.ledger.file || "state.json"), `tui-${paneId.replace(/[^A-Za-z0-9]/g, "_")}.log`)
    this.#refreshFeedSubs() // 新 pane 入列：feed 重订阅把它的状态事件也收进来
    await this.#h(["pane", "run", paneId, this.#launchCommand(paneId, this.tuiLog, { cleanEnv: cleanEnv || this.cleanEnv === true })], { lenient: true, timeout: 60000 })
    // 顺序不能反：先等 TUI 主屏，再注册 agent（注册后才能开始 agent get 轮询，见 #waitReady 注释）。
    await this.#waitReady(paneId)
    await this.#registerAgent(paneId)
    return { workspaceId, paneId, cwd }
  }

  async open({ name, repo = "", prompt, plainCwd = false, cleanEnv = false }) {
    const key = String(name ?? "").trim() || `zcode-open-${++this.seq}`
    this.log(`zcode open ${key}（herdr，阻塞跑首轮）`)
    const entry = { key, name: key, sessionId: "", convId: "", paneId: "", workspaceId: "", cwd: String(repo ?? ""), status: "running", lastReply: "", updatedAt: Date.now() }
    return enqueueChain(this.chains, key, async () => {
      try {
        const prov = await this.#provision({ name: key, repo, plainCwd, cleanEnv })
        Object.assign(entry, prov, { convId: prov.paneId })
        this.ledger.put(entry)
        await this.#turnBlocking({ entry, prompt })
        return { ok: true, convId: entry.convId, name: key, sessionId: entry.sessionId, response: entry.lastReply }
      } catch (e) {
        // workspace 建出来但后续失败：句柄留在账本里（archive 能收尾），状态落 error 免得永远 running。
        this.ledger.recordTurn(entry, { status: "error", error: e.message })
        throw e
      }
    })
  }

  async openNew({ name, prompt, noWait = true, repo = "", plainCwd = false, cleanEnv = false }) {
    const key = String(name ?? "").trim() || `zcode-new-${++this.seq}`
    if (!noWait) return this.open({ name: key, prompt, repo, plainCwd, cleanEnv })
    const slug = key.replace(/\s+/g, "-").slice(0, 60)
    const pseudo = `zcode-${slug}-${++this.seq}`
    this.log(`zcode open ${key}（herdr 后台跑首轮，伪 id ${pseudo}）`)
    const entry = { key: pseudo, name: key, sessionId: "", convId: "", paneId: "", workspaceId: "", cwd: String(repo ?? ""), status: "running", lastReply: "", updatedAt: Date.now() }
    this.ledger.put(entry, [key])
    this.queued.add(pseudo)
    // 新会话没有前轮要排队：直接开工，保证 deliver 返回时 status 立刻可见 running。
    enqueueChain(this.chains, pseudo, async () => {
      try {
        const prov = await this.#provision({ name: key, repo, plainCwd, cleanEnv })
        Object.assign(entry, prov, { convId: prov.paneId })
        this.ledger.put(entry)
        await this.#turnBackground({ entry, prompt })
      } catch (e) {
        this.ledger.recordTurn(entry, { status: "error", error: e.message, prompt })
        this.log(`zcode ${entry.name} 首轮失败：${e.message}`)
      }
    }).catch((e) => this.log(`zcode ${entry.name} 首轮失败：${e.message}`)).finally(() => this.queued.delete(pseudo))
    return { ok: true, convId: pseudo, name: key, sessionId: "", background: true }
  }

  async send(name, text) {
    const entry = this.ledger.entry(name)
    this.log(`zcode send ${entry.name}（herdr 阻塞续跑）`)
    await enqueueChain(this.chains, entry.key, async () => {
      if (!entry.paneId) throw new ZcodeError(`会话 ${entry.name} 还没拿到 herdr pane（可能首轮还没建好），稍后再发`, { code: "zcode_error" })
      await this.#turnBlocking({ entry, prompt: text })
    })
    return { ok: true, convId: entry.convId, name: entry.name, response: entry.lastReply }
  }

  // notify/steer/queue：排队投进 TUI（输入框自动排队），只确认「派出去了」。
  // 同步先标 running——派单返回的那一刻 watch 就能看到在跑。
  async #resumeBackground(target, text, label) {
    const entry = this.ledger.targetForResume(target)
    // 排队前同步验活：agent_gone/blocked 在这里就抛，调用方拿到明确失败
    // （该重试重试、该重建重建），不再「排队成功、后台静默失败」地假成功——
    // 2026-12-09 飞书 router 无回复事故的根因：queue 报成功刷新 lastSentAt，
    // 后台才发现 pane 上 TUI 已退，24h stale 重建永远不触发。
    await this.#assertDeliverable(entry)
    this.log(`zcode ${label} ${entry.name}（herdr 排队后台续跑）`)
    this.markRunning(entry)
    this.queued.add(entry.key)
    enqueueChain(this.chains, entry.key, async () => {
      if (!entry.paneId) throw new ZcodeError(`会话 ${entry.name} 还没拿到 herdr pane`, { code: "zcode_error" })
      await this.#turnBackground({ entry, prompt: text })
    }).catch((e) => this.log(`zcode ${label} ${entry.name} 失败：${e.message}`)).finally(() => this.queued.delete(entry.key))
    return { ok: true, convId: entry.convId, name: entry.name, background: true }
  }

  notify(target, text) {
    return this.#resumeBackground(target, text, "notify")
  }

  steer(target, text) {
    return this.#resumeBackground(target, text, "steer")
  }

  queue(target, text) {
    return this.#resumeBackground(target, text, "queue")
  }

  async status(target) {
    const entry = this.ledger.entry(target)
    const running = await this.isRunning(entry)
    const shape = this.statusShape(entry, running)
    // 失败轮把 db 里的中断错误带上：phaseOf→failed→watch 走 Turn failed 链（自动续跑/需人工介入）。
    // finalText 为空时 service 用 status.error 兜底出「这一轮失败：…」。
    const turn = await this.#turnState(entry)
    if (turn.failed && shape.status !== "error") {
      shape.status = "error"
      shape.error = String(turn.error ?? "轮次中断（Turn failed）")
    }
    return shape
  }

  // 轮次真值（2026-12-10 用户拍板）：watch 的轮次状态只认 zcode 会话库。
  // Turn failed 后 herdr 插件可能长期报 working（2026-12-10 #736 编码两次断流都卡在 running，
  // 通知到不了路由）——db 的最后一发消息才是权威。账本缺 sessionId 的条目做一次保守认领：
  // 目录 + 打开时间窗内恰好一条会话才认（认领错会话的轮次状态比查不到更糟），结果进程内缓存。
  // 会话库会话 id：条目现役 sessionId 优先，缺了走保守认领（认领错会话比查不到更糟），结果进程内缓存。
  async #entrySessionId(entry) {
    let sid = String(entry?.sessionId ?? "").trim()
    if (!sid && entry?.paneId) {
      sid = this.adopted.get(entry.key) ?? (await this.#adoptSessionId(entry).catch(() => ""))
      if (sid) this.adopted.set(entry.key, sid)
    }
    return sid
  }

  async #turnState(entry) {
    const sid = await this.#entrySessionId(entry)
    if (!sid) return { unknown: true }
    return this.zc.turnState(sid).catch(() => ({ unknown: true }))
  }

  // 最后一轮结论原文（2026-12-10 通知改造）：结论真值与轮次状态同源，直读会话库——
  // 载体的 lastReply 会陈旧/拿不到（2026-12-10 交付会话通知只剩状态壳）。读不到给空串，调用方回落载体口径。
  async finalReply(target) {
    const entry = this.ledger.targetForResume(target)
    const sid = await this.#entrySessionId(entry)
    if (!sid) return ""
    return this.zc.lastReplyText(sid).catch(() => "")
  }

  // 保守认领：目录归一 + [打开时间-60s, ∞) 窗口内恰好一条会话才返回它的 id。
  async #adoptSessionId(entry) {
    const dir = String(entry?.cwd ?? "").trim()
    if (!dir || !this.zc.available()) return ""
    let real = dir
    try {
      real = fs.realpathSync(real)
    } catch {}
    const escd = real.replace(/'/g, "''")
    const since = Math.max(0, Number(entry?.updatedAt ?? 0) - 60_000)
    const r = await exec("sqlite3", ["-readonly", this.zc.dbPath,
      `SELECT id FROM session WHERE directory='${escd}' AND time_created>=${since}`], { timeout: 10000 })
    const ids = String(r.stdout ?? "").split("\n").map((x) => x.trim()).filter(Boolean)
    return ids.length === 1 ? ids[0] : ""
  }

  // 在跑判定（工单 #12 活性修正 + 2026-12-10 真值改造）：进程内跟踪链 > zcode 会话库轮次状态 >
  // herdr 插件状态（仅 db 不可用时兜底）。db 三态：开着=在跑；失败轮=不在跑（status() 带 error）；
  // 收轮只补 db 看不到的后台 exec（run_in_background 的长任务还在跑的 pane 别报收工）。
  async isRunning(entry) {
    if (this.blocking.has(entry.key) || this.pollers.has(entry.key) || this.queued.has(entry.key)) return true
    if (!entry.paneId) return entry.status === "running" // 还在建 workspace/pane，算跑着
    const turn = await this.#turnState(entry)
    if (turn.running) return true
    if (turn.failed) return false
    if (turn.finished) return this.#backgroundProbe(entry.paneId)
    // db 不可用（无 sessionId/库缺失/查询失败）：回落 herdr 插件状态（旧口径）
    const { status: st } = await this.#agentState(entry.paneId).catch(() => ({ status: "" }))
    if (st === "working" || st === "blocked") return true
    return this.#backgroundProbe(entry.paneId)
  }

  async runningMap() {
    // pane → 状态一次拿全；pane 消失按没在跑算（条目仍在 map，watch 的 gone 语义是「不在 map」）。
    const entries = Object.values(this.ledger.data.sessions)
    let states = {}
    if (this.core) {
      // 事件缓存优先：feed 推送的 pane.agent_status_changed 实时维护，多数轮次不再发 agent list
      for (const entry of entries) {
        const pid = String(entry.paneId ?? "")
        const c = pid && this.#agentCache.get(pid)
        if (c) states[pid] = c.status
      }
      // 缓存没覆盖到的 pane（新开/漏事件）→ 一次 agent list 对账，结果回填缓存
      const missing = entries.some((e) => e.paneId && states[String(e.paneId)] === undefined)
      if (missing) {
        try {
          const agents = await this.core.agentList()
          for (const a of agents) {
            states[a.pane_id] = String(a.agent_status ?? "")
            this.#agentCache.set(a.pane_id, { status: states[a.pane_id], seq: Number(a.state_change_seq ?? 0), at: Date.now() })
          }
        } catch (e) {
          if (e instanceof HerdrCoreError && e.code === "herdr_core_unavailable") {
            this.#logCoreFallback(`agent list：${e.message}`)
          }
        }
      }
    }
    if (!Object.keys(states).length) {
      // 未启用 socket 或 socket 侧没给出清单：回落 CLI agent list
      try {
        const parsed = await this.#json(["agent", "list"], { timeout: 30000 })
        for (const a of parsed?.result?.agents ?? []) states[a.pane_id] = String(a.agent_status ?? "")
      } catch {}
    }
    const tracked = (entry) => this.blocking.has(entry.key) || this.pollers.has(entry.key) || this.queued.has(entry.key)
    // 批量轮次真值（2026-12-10）：db 先行，单查询防 N 次 sqlite3——失败轮不在跑、开着=在跑，
    // herdr 插件的 working 只在 db 不可用（unknown）时才采信（Turn failed 后它可能长期报 working）。
    let turns = {}
    try {
      turns = await this.zc.turnStates(entries.map((e) => String(e.sessionId ?? "").trim()).filter(Boolean))
    } catch {}
    // 后台 exec 探活（工单 #12）：轮已收的 pane 仍可能挂着 run_in_background 的长命令
    // （zcode 前台命令有上限，长测试必然走后台），TUI 在 Activity 区渲染「N in background」。
    // 探谁：db 判收轮的 pane（不看插件状态——它可能陈旧）；db unknown 且插件报空闲的 pane（旧口径）。
    // failed 轮不探——失败即收，别让残留探活把失败轮又报回 running。
    const probePaneIds = new Set(
      entries
        .filter((entry) => {
          if (!entry.paneId || tracked(entry)) return false
          const turn = turns[String(entry.sessionId ?? "").trim()] ?? { unknown: true }
          if (turn.failed) return false
          if (turn.finished) return true
          return turn.unknown && !["working", "blocked"].includes(states[entry.paneId] ?? "")
        })
        .map((entry) => entry.paneId),
    )
    const bgActive = new Map()
    await Promise.all(
      [...probePaneIds].map(async (paneId) => {
        if (await this.#backgroundProbe(paneId)) bgActive.set(paneId, true)
      }),
    )
    const out = {}
    for (const entry of entries) {
      const sid = String(entry.sessionId ?? "").trim()
      const turn = turns[sid] ?? { unknown: true }
      const st = entry.paneId ? states[entry.paneId] ?? "" : ""
      const exec = entry.paneId ? bgActive.has(entry.paneId) : false
      // pane 真值覆盖账本状态：turn 结束后 pane 又进 working/blocked（人工插手、后台任务唤起）
      // 也如实报 running；账本 status 只是轮次簿记，不是活性。
      const running =
        tracked(entry) ||
        (!entry.paneId && entry.status === "running") ||
        (turn.failed ? false : turn.finished ? exec : turn.unknown ? st === "working" || st === "blocked" || exec : true)
      const shape = { running, title: entry.name, active: false, ...(exec ? { execRunning: true } : {}) }
      // watch 绑的是派单时返回的句柄：openNew 的伪 id（entry.key）、open 的 paneId、真 sess id
      // 都可能是 watch 目标，三键全给（去重）。
      for (const k of new Set([entry.convId, entry.key, entry.sessionId].filter(Boolean))) {
        out[k] = shape
      }
    }
    return out
  }

  // pane 屏幕探活：有活跃后台任务时 TUI Activity 区渲染「N in background」。
  // 每 pane 15s 缓存一次（watch 轮询 20s 一轮，等于每轮至多一次 pane read）。
  #backgroundProbe(paneId) {
    const cached = this.bgProbes.get(paneId)
    const now = Date.now()
    if (cached && now - cached.at < 15000) return Promise.resolve(cached.active)
    const probe = this.#readPane(paneId, 40)
      .then((text) => /\d+\s+in\s+background/i.test(ZcodeHerdrDriver.#plainText(text)))
      .catch(() => false)
      .then((active) => {
        this.bgProbes.set(paneId, { at: Date.now(), active })
        return active
      })
    // 先占缓存位，避免并发探活打同一 pane
    this.bgProbes.set(paneId, { at: now, active: cached?.active ?? false })
    return probe
  }

  // 去掉 ANSI/OSC 控制序列再匹配屏幕文案（真实 pane read 是原始 PTY 输出）。
  static #plainText(text) {
    return String(text ?? "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
  }

  // 停掉后台定时器与 herdr 事件 feed（服务收口/测试清场/短命 CLI 用）。
  dispose() {
    for (const key of [...this.idleExitTimers.keys()]) this.cancelIdleExit(key)
    try {
      this.core?.feed?.close?.()
    } catch {}
  }

  async archive(target) {
    const entry = this.resolve(target)
    if (entry) {
      this.cancelIdleExit(entry.key)
      this.stop(entry.key)
      if (entry.workspaceId) {
        await this.#h(["workspace", "close", entry.workspaceId], { lenient: true, timeout: 30000 }).catch(() => {})
      }
      const timer = this.pollers.get(entry.key)
      if (timer) clearTimeout(timer)
      this.pollers.delete(entry.key)
      this.idleStreak.delete(entry.key)
      this.ledger.remove(entry)
      this.log(`zcode archive ${entry.name}（关 herdr workspace，清账本）`)
    }
    return { ok: true }
  }

  // stop：给 pane 发 esc 打断当前轮/关掉权限对话框（会话本身还在，可继续 send）。
  stop(target) {
    const entry = this.resolve(target)
    if (!entry?.paneId) return { ok: false, stopped: false }
    const { cmd, baseArgs } = this.herdr
    for (const key of ["escape", "escape"]) {
      try {
        const child = spawn(cmd, [...baseArgs, "pane", "send-keys", entry.paneId, key], { stdio: "ignore", detached: true })
        child.unref()
      } catch {}
    }
    return { ok: true, stopped: true }
  }

  // start：doctor --start——herdr 版本/server/zcode runtime/插件四项检查，能拉则拉。
  async start() {
    const problems = []
    // 1) herdr 本体
    let herdrVersion = ""
    try {
      const r = await exec(this.herdr.cmd, [...this.herdr.baseArgs, "--version"], { timeout: 30000 })
      herdrVersion = String(r.stdout ?? "").trim().split("\n")[0]
      const mm = /(\d+)\.(\d+)\.(\d+)/.exec(herdrVersion)
      if (mm) {
        const [maj, min, pat] = mm.slice(1).map(Number)
        if (maj * 10000 + min * 100 + pat < 905) problems.push(`herdr 需要 ≥0.9.5（现在 ${herdrVersion}，brew upgrade herdr）`)
      }
    } catch (e) {
      throw new ZcodeError(`herdr 不可用：${String(e.stderr || e.message).slice(-200)}`, { code: "bin_missing" })
    }
    // 2) server（没跑就分离拉起，再探一次）
    let serverOk = false
    try {
      const r = await exec(this.herdr.cmd, [...this.herdr.baseArgs, "status", "server"], { timeout: 15000 })
      serverOk = /running/i.test(String(r.stdout ?? ""))
    } catch {}
    if (!serverOk) {
      try {
        const child = spawn(this.herdr.cmd, [...this.herdr.baseArgs, "server"], { stdio: "ignore", detached: true, env: { ...process.env } })
        child.unref()
      } catch {}
      await sleep(2500)
      try {
        const r = await exec(this.herdr.cmd, [...this.herdr.baseArgs, "status", "server"], { timeout: 15000 })
        serverOk = /running/i.test(String(r.stdout ?? ""))
      } catch {}
    }
    if (!serverOk) problems.push("herdr server 没起来（手动跑 `herdr server` 看报错）")
    // 3) zcode runtime（直接跑 cjs 的 --version；启动器在 pane 里会卡，这里不经过它）
    let zcVersion = ""
    if (this.runtime.baseArgs.length > 0 && isScriptPath(this.runtime.baseArgs[0])) {
      try {
        const r = await exec(this.runtime.cmd, [...this.runtime.baseArgs, "--version"], { timeout: 60000 })
        zcVersion = String(r.stdout ?? "").trim().split("\n").find(Boolean) ?? ""
      } catch (e) {
        problems.push(`zcode runtime 探活失败：${String(e.stderr || e.message).slice(-160)}`)
      }
    } else {
      problems.push("找不到 zcode runtime cjs（可配 zcode.tuiBin，如 `node /path/vendor/zcode.cjs`）")
    }
    // 4) herdr-zcode 插件：查 setting.json 的 plugins.dirs 里有没有装好
    const pluginOk = this.#pluginInstalled()
    if (!pluginOk) problems.push("herdr-zcode 插件没装：zcode plugins marketplace 指向 zcode-cli 仓库的 integrations/herdr，或把插件目录挂进 ~/.zcode/cli/setting.json 的 plugins.dirs")
    if (problems.length) throw new ZcodeError(problems.join("；"), { code: "zcode_error" })
    return { ok: true, version: `${herdrVersion} / ${zcVersion}`.trim() }
  }

  #pluginInstalled() {
    const p = expandHome(process.env.ZCODE_CLI_SETTINGS_FILE || path.join(expandHome("~/.zcode"), "cli", "setting.json"))
    let dirs = []
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"))
      dirs = parsed?.plugins?.dirs ?? []
    } catch {
      return false
    }
    for (const d of dirs) {
      const manifest = path.join(expandHome(String(d)), ".zcode-plugin", "plugin.json")
      try {
        if (JSON.parse(fs.readFileSync(manifest, "utf8"))?.name === HERDR_SOURCE) return true
      } catch {}
    }
    return false
  }

  resolve(target) {
    return this.ledger.resolve(target)
  }
}
