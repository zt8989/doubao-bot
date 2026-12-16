#!/usr/bin/env node
// foreman：会话编排（会话载体 + herdr）+ 常驻服务（会话监听与异步通知）。
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { expandHome, parseArgs, sleep, truthy } from "../src/util.mjs"
import { listAgentPrompts } from "../src/builtin-prompts.mjs"

const strFlag = (v) => (v === undefined || v === null || v === true || v === false ? "" : String(v))
// 优雅关闭的强退上限：close() 挂死时强制 exit 1，launchd（KeepAlive 非零拉起）据此自愈。
const SERVE_CLOSE_FORCE_EXIT_MS = 8000
import { loadConfig } from "../src/config.mjs"
import { Book } from "../src/book.mjs"
import { DwsDriver } from "../src/dwsdrv.mjs"
import { git, branchExists } from "../src/gitx.mjs"
import { ensureService, callRaw, ServiceError, resolvePort, resolveTarget, portFileOf, readPortFile } from "../src/svclient.mjs"
import { Command } from "commander"
import { startServer, pingOnce, DEPRECATED_COMMANDS } from "../src/service.mjs"

// 废弃命令告警（2026-12-11 用量统计）：stderr 一行，不影响执行；观察期后整条删除。
function warnDeprecated(rpcCmd) {
  const reason = DEPRECATED_COMMANDS.get(String(rpcCmd ?? ""))
  if (reason) console.error(`⚠ [废弃] foreman ${rpcCmd}：${reason}（仍会执行；长期无使用将删除）`)
}
import { sessionTasks, formatSessionTasks } from "../src/tasktree.mjs"
import { safeRestartDecision, waitForSafeWindow, tasksSnapshot } from "../src/restart.mjs"
import { makeSessionAdapter } from "../src/workflow/adapters/session.mjs"

const HELP = `foreman — 会话编排 + 常驻服务

用法：
  foreman serve [--daemon] [-c <配置>]
  foreman stop [-c <配置>]
  foreman ping [-c <配置>]
  foreman status [-c <配置>]
  foreman roles                         列出全部岗位：内置岗位 + ~/.foreman/agents/ 外置（<名称>.md 即岗位）
  foreman doctor [-c <配置>] [--start]  体检：dws / herdr / 仓库基线 / 邮件通道
  foreman watch add <会话id|标题> [--notify <会话id|标题>]
  foreman watch list|rm|poll
  foreman session open --role <岗位名> [--task <已存在的task名称>]
                    --repo <worktree绝对路径> | --cwd <普通目录绝对路径>
                    --task-file <任务包绝对路径>
  foreman session history <会话名|sess_会话id> [--max-chars <字数>]
  foreman session archive <会话名|convId>
  foreman steer <会话名|convId> --text <续说内容>
  foreman orch show
  foreman report --text <结论> [--file <结论文档>] [--session <会话名|convId>]
  foreman task new <名称> --memo "<一句话目标>" [--agent <会话名>]
  foreman task memo <名称> --text "<备忘>"
  foreman task bind|unbind <名称> --agent <会话名>
  foreman task list|show [名称] [--state open|closed]
  foreman task close <名称>
  foreman task report --text <结论> [--file <结论文档>]
  foreman build run --cmd "<构建/测试命令>" [--cwd <目录>] [--wait-minutes <分钟>] [--session <会话名>]
  foreman send --type mail|lark|feishu|wechat ...
  foreman outbox list [--limit <N>] [--status <状态>] [--channel <通道>]
  foreman outbox run
  foreman inbox list [--limit <N>]
  foreman worker run
  foreman service restart [--safe] [--wait] [--timeout <分钟>]
  foreman tasks [--json]
  foreman sessions
  foreman help

常驻服务：
  serve       前台起服务；--daemon 后台起，父进程等握手成功后返回
  ping/status 问服务状态
  watch add   登记一条监听（target 是会话 id 或侧边栏标题）
  watch list/rm/poll   看登记 / 删一条 / 立刻跑一轮（取证排障用）

执行载体（配置 agent）：noop = 不开会话（默认）；dws = 豆包桌面端；
zcode = ZCode CLI（真正有人干活，不依赖豆包；TUI 常驻 herdr 窗格，可围观/插手/批权限）。

测试环境：
  FOREMAN_CONFIG_DIR=<目录> foreman serve
              从该目录读取 config.json；未显式配置的 state、SQLite、pid、日志、端口文件与记忆目录都隔离到该目录。
              监听端口仍由 config.json 的 service.http.port 配置；显式 -c <配置> 优先于环境目录。
`
const out = (o) => {
  process.stdout.write(JSON.stringify(o, null, 2) + "\n")
}

function logTo(file) {
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}\n`
    process.stderr.write(line)
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, line)
    } catch {}
  }
}

function makeCtx(cfg, extra = {}) {
  const log = logTo(path.join(path.dirname(cfg.stateFile), "run.log"))
  return {
    cfg,
    book: new Book(cfg.stateFile),
    session: makeSessionAdapter(cfg, { log }),
    log,
    ...extra,
  }
}

// ---- 服务命令 ----

function spawnDetached(cfg) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bin = path.resolve(here, "foreman.mjs")
  fs.mkdirSync(path.dirname(cfg.service.logFile), { recursive: true })
  const fd = fs.openSync(cfg.service.logFile, "a")
  const args = ["serve"]
  if (cfg.configPath) args.push("-c", cfg.configPath)
  const child = spawn(process.execPath, [bin, ...args], {
    detached: true,
    stdio: ["ignore", fd, fd],
  })
  child.unref()
  return child
}

async function cmdServe(pos, flags) {
  // 标记 serve 进程身份：rpc stop 收口后靠它决定是否自行退出（测试/库调用不退）。
  process.env.FOREMAN_SERVE = "1"
  const cfg = loadConfig(flags.config)
  const log = logTo(cfg.service.logFile)

  // 已经有活的服务在跑？直接报告 already-running。
  const probePort = readPortFile(portFileOf(cfg)) || Number(cfg.service?.http?.port) || 0
  try {
    const r = await pingOnce(probePort, 300)
    out({ ok: true, skipped: "already-running", pid: r.pid, info: r })
    return
  } catch {}

  if (truthy(flags.daemon)) {
    const child = spawnDetached(cfg)
    const deadline = Date.now() + (cfg.service.handshakeTimeoutMs ?? 5000)
    while (Date.now() < deadline) {
      await sleep(200)
      try {
        const port = readPortFile(portFileOf(cfg))
        if (!port) continue
        const r = await pingOnce(port, 200)
        out({ ok: true, started: true, pid: child.pid, port, info: r })
        return
      } catch {}
    }
    process.stderr.write("✗ foreman 服务没起来：握手超时\n")
    process.stderr.write(`  手动起看错误：foreman serve（前台）\n  看日志：cat ${cfg.service.logFile}\n`)
    process.exit(1)
  }

  // 前台：起 HTTP 服务（RPC + 控制台），跑轮询，等信号退出。
  const book = new Book(cfg.stateFile)
  const dws = new DwsDriver({ bin: cfg.dws?.bin ?? "dws", mode: cfg.dws?.mode, model: cfg.dws?.model, log })
  let started
  try {
    started = await startServer({ cfg, book, dws, log })
  } catch (e) {
    if (e.code === "already-running") {
      out({ ok: true, skipped: "already-running", error: e.message })
      return
    }
    if (e.code === "port-in-use") {
      process.stderr.write(`✗ foreman 服务没起来：${e.message}\n`)
      process.stderr.write(`  改端口：配置 service.http.port，或删掉 ${portFileOf(cfg)} 后重试\n`)
      process.exit(1)
    }
    throw e
  }
  const { close } = started
  log(`foreman 服务已起：pid=${process.pid} http=${started.http} portFile=${started.portFile}`)
  let stopping = false
  const onSig = async (sig) => {
    if (stopping) return
    stopping = true
    log(`收到 ${sig}，关闭服务`)
    // 优雅关闭挂死保险（2026-12-09 实测：feishu WS/调度器不退时 close() 永不返回，
    // 进程僵在半关闭态占着资源，launchd KeepAlive 只认非 0 退出——这里强退 1 正好触发拉起）。
    const force = setTimeout(() => {
      log(`优雅关闭超时（${Math.round(SERVE_CLOSE_FORCE_EXIT_MS / 1000)}s），强制退出（exit 1）`)
      process.exit(1)
    }, SERVE_CLOSE_FORCE_EXIT_MS)
    force.unref?.()
    try { await close() } catch {}
    clearTimeout(force)
    process.exit(0)
  }
  process.on("SIGTERM", () => onSig("SIGTERM"))
  process.on("SIGINT", () => onSig("SIGINT"))
}

async function cmdPing(pos, flags) {
  const cfg = loadConfig(flags.config)
  const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "ping" }, 3000)
  out({ ok: true, ...r })
}

// foreman roles：列出全部可用岗位（内置四岗 + ~/.foreman/agents/ 外置）。
// 纯本地文件扫描，不经服务——serve 没起也能列；解析口径与本文件夹优先一致。
async function cmdRoles(_pos, flags) {
  const prompts = listAgentPrompts()
  const external = prompts.filter((p) => p.source === "external")
  const builtin = prompts.filter((p) => p.source === "builtin")
  console.log(`岗位清单（内置 ${builtin.length} / 外置 ${external.length}）：`)
  for (const p of prompts) {
    const tag = p.source === "external" ? (p.overrides ? "外置（覆盖同名内置）" : "外置") : "内置"
    console.log(`  ${p.name.padEnd(14)} ${tag.padEnd(14)} ${p.path}`)
  }
  out({ ok: true, prompts })
}

// foreman stop：收口在跑的服务（rpc stop → close → serve 进程自行退出）。
// 服务本来就没起不算错：清掉陈旧 pid/port 文件，把「没在跑」如实报出来。
async function cmdStop(_pos, flags) {
  const cfg = loadConfig(flags.config)
  let r
  try {
    r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "stop" }, 8000)
  } catch (e) {
    const { servicePaths } = await import("../src/service.mjs")
    const paths = servicePaths(cfg)
    for (const f of [paths.pidFile, paths.portFile]) {
      try { fs.rmSync(f, { force: true }) } catch {}
    }
    return out({ ok: true, stopped: false, message: `服务没在跑（${String(e.message || e).slice(0, 80)}）；已清理陈旧 pid/port 文件。再起：foreman serve --daemon` })
  }
  if (r.ok === false) {
    process.exitCode = 1
    return out(r)
  }
  out({ ok: true, stopped: true, pid: r.pid, message: `已停止（pid=${r.pid}）。再起：foreman serve --daemon` })
}
async function cmdStatus(pos, flags) {
  const cfg = loadConfig(flags.config)
  const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "status" }, 3000)
  out({ ok: true, ...r })
}

async function cmdWatch(pos, flags) {
  const cfg = loadConfig(flags.config)
  const sub = pos.shift()
  if (!sub) throw new Error("用法：foreman watch add|list|rm|poll ...")
  if (sub === "list") {
    const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "watch list" }, 3000)
    return out({ ok: true, ...r })
  }
  if (sub === "poll") {
    warnDeprecated("poll")
    const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "poll" }, 60000)
    return out({ ok: true, ...r })
  }
  if (sub === "add") {
    const target = pos.shift()
    if (!target) throw new Error("用法：foreman watch add <会话id|标题> [--notify <目标>]")
    const req = {
      id: "cli",
      cmd: "watch add",
      target,
      notifyTo: flags.notify && flags.notify !== true ? String(flags.notify) : "",
    }
    const r = await callRaw(resolveTarget(cfg), req, 3000)
    return out({ ok: true, ...r })
  }
  if (sub === "rm" || sub === "remove") {
    const target = pos.shift()
    if (!target) throw new Error("用法：foreman watch rm <会话id|标题>")
    const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "watch remove", target }, 3000)
    return out({ ok: true, ...r })
  }
  throw new Error(`未知 watch 子命令：${sub}（add|list|rm|poll）`)
}



// foreman task report：主动把结论推一条进 Inbox（投给开你会话的发起方）。
// 指纹与轮询同源（status chars/head/tail），主动上报后轮询对同一轮免重——双通道只重不丢。
async function cmdTaskReport(pos, flags) {
  const cfg = loadConfig(flags.config)
  const fileFlag = strFlag(flags.file)
  const text = strFlag(flags.text) || (fileFlag ? fs.readFileSync(fileFlag, "utf8") : "")
  if (!text.trim()) throw new Error("用法：foreman task report --text <结论> [--file <结论文档>] [--session <会话名|convId>]")
  const session = strFlag(flags.session) || String(process.env.HERDR_PANE_ID ?? "").trim()
  if (!session) throw new Error("认不出会话身份（环境里没有 HERDR_PANE_ID）：请显式 --session <会话名|convId>")
  const r = await callRaw(await resolvePort(cfg), { id: "cli", cmd: "task report", text, session }, 60000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}

// ---- 原有命令 ----



// foreman task：显式 task 账本（db）。一个 task 串多个 agent 会话；
// task close 一键收摊：串联关闭全部绑定 agent（进程级：打断+关 workspace+清账本）。
async function cmdTask(pos, flags) {
  const cfg = loadConfig(flags.config)
  const sub = pos.shift()
  // `foreman task report`：转发给主动回投命令（task 账本自身没有 report 子命令）
  if (sub === "report") return cmdTaskReport(pos, flags)
  const name = String(pos.shift() ?? "").trim()
  const rpc = (extra = {}, timeout = 60000) => callRaw(resolveTarget(cfg), { id: "cli", cmd: `task ${sub}`, name, ...extra }, timeout)
  if (sub === "new") {
    if (!name || !strFlag(flags.memo)) throw new Error('用法：foreman task new <名称> --memo "<Goal 一句话目标>" [--agent <会话名>]（Goal 必填）')
    const r = await rpc({ memo: strFlag(flags.memo) || "", issues: strFlag(flags.issue) || "", agents: strFlag(flags.agent) || "" })
    if (!r.ok) throw new Error(`${r.error}：${r.message ?? ""}`)
    return out({ ok: true, ...r })
  }
  if (sub === "memo") {
    if (!name || !strFlag(flags.text)) throw new Error("用法：foreman task memo <名称> --text \"<备忘>\"")
    const r = await rpc({ memo: strFlag(flags.text) })
    if (!r.ok) throw new Error(`${r.error}：${r.message ?? ""}`)
    return out({ ok: true, ...r })
  }
  if (sub === "bind" || sub === "unbind") {
    if (!name || !strFlag(flags.agent)) throw new Error(`用法：foreman task ${sub} <名称> --agent <会话名>`)
    const r = await rpc({ agent: strFlag(flags.agent) || "", issue: strFlag(flags.issue) || "" })
    if (!r.ok) throw new Error(`${r.error}：${r.message ?? ""}`)
    return out({ ok: true, ...r })
  }
  if (sub === "list") {
    const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "task list", state: strFlag(flags.state) || "" }, 15000)
    return out({ ok: true, ...r })
  }
  if (sub === "show") {
    const r = await rpc({})
    if (!r.ok) throw new Error(`${r.error}：${r.message ?? ""}`)
    return out({ ok: true, ...r })
  }
  if (sub === "close") {
    if (!name) throw new Error("用法：foreman task close <名称>")
    const r = await rpc({}, 300000)
    if (!r.ok) throw new Error(`${r.error}：${r.message ?? ""}`)
    return out({ ok: true, ...r })
  }
  throw new Error("用法：foreman task new|memo|bind|unbind|list|show|close …")
}

// service restart：重启常驻服务。--safe 是安全重启：tasks --json 无
// running 会话才动手，有就拒绝并列出会话名；--wait 等安全窗口自动重启。
// 重启段复用 stop 的 rpc 收口 + serve --daemon 拉起：先等旧进程真的退了再拉新，
// 免得新 serve 撞上还没退干净的旧实例报 already-running 后直接退出。
async function cmdService(pos, flags) {
  const cfg = loadConfig(flags.config)
  const sub = String(pos.shift() ?? "")
  if (sub !== "restart") throw new Error("用法：foreman service restart [--safe] [--wait] [--timeout <分钟>]")
  if (flags.safe === true) {
    const check = async () => safeRestartDecision(await tasksSnapshot(cfg))
    let decision = await check()
    if (!decision.safe && flags.wait === true) {
      const timeoutMs = (Number(flags.timeout) || 120) * 60000
      process.stderr.write(`有在跑会话，等安全窗口（最多 ${Math.round(timeoutMs / 60000)} 分钟）：${decision.running.map((r) => r.name || r.convId).join("、")}\n`)
      const waited = await waitForSafeWindow({ check, timeoutMs })
      decision = waited.decision
      if (!waited.ok) {
        process.exitCode = 1
        return out({ ok: false, reason: "timeout", running: decision.running, message: "等超时仍有在跑会话，未重启" })
      }
    }
    if (!decision.safe) {
      process.exitCode = 1
      return out({
        ok: false,
        reason: "running-sessions",
        running: decision.running,
        message: `有 ${decision.running.length} 条在跑会话，拒绝重启（--wait 可等安全窗口）：`
          + decision.running.map((r) => `${r.name || r.convId}${r.issueKey ? `·${r.issueKey}` : ""}`).join("、"),
      })
    }
    if (decision.statusSource === "unavailable") {
      process.stderr.write(`注意：会话状态源不可用（${decision.statusError || "无载体状态"}），无法确认在跑会话，按无 running 放行\n`)
    }
  }
  let stopped = false
  try {
    const r = await callRaw(resolveTarget(cfg), { id: "cli", cmd: "stop" }, 8000)
    stopped = r.ok !== false
  } catch {
    // 服务本来就没在跑：清掉陈旧 pid/port 文件，直接走拉起。
    const { servicePaths } = await import("../src/service.mjs")
    const paths = servicePaths(cfg)
    for (const f of [paths.pidFile, paths.portFile]) {
      try { fs.rmSync(f, { force: true }) } catch {}
    }
  }
  if (stopped) {
    const downDeadline = Date.now() + 6000
    while (Date.now() < downDeadline) {
      try {
        await pingOnce(readPortFile(portFileOf(cfg)) || Number(cfg.service?.http?.port) || 0, 150)
      } catch { break }
      await sleep(200)
    }
  }
  const child = spawnDetached(cfg)
  const deadline = Date.now() + (cfg.service.handshakeTimeoutMs ?? 5000)
  while (Date.now() < deadline) {
    await sleep(200)
    try {
      const port = readPortFile(portFileOf(cfg))
      if (!port) continue
      const r = await pingOnce(port, 200)
      return out({ ok: true, restarted: true, stopped, safe: flags.safe === true, pid: child.pid, port, info: r })
    } catch {}
  }
  process.exitCode = 1
  return out({ ok: false, message: `旧服务已停（stopped=${stopped}）但新服务握手超时（spawn pid=${child.pid}）。手动起：foreman serve --daemon；看日志：cat ${cfg.service.logFile}` })
}



async function cmdTasks(pos, flags) {
  const cfg = loadConfig(flags.config)
  const result = await sessionTasks(makeCtx(cfg))
  if (flags.json) return out(result)
  process.stdout.write(formatSessionTasks(result))
}



async function cmdSessions(_pos, flags) {
  const cfg = loadConfig(flags.config)
  const { defaultLedgerPath } = await import("../src/zcodedrv.mjs")
  const carrier = String(cfg.agent ?? "").trim().toLowerCase()
  const ledgerFile = String(cfg.zcode?.ledger ?? "").trim() || defaultLedgerPath(cfg)
  const sessions = []
  if (fs.existsSync(ledgerFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(ledgerFile, "utf8"))
      for (const s of Object.values(data.sessions ?? {})) {
        sessions.push({
          name: s.name,
          convId: s.convId,
          sessionId: s.sessionId || "",
          status: s.status,
          error: s.error || "",
          replyTail: String(s.lastReply ?? "").slice(-300),
          updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : "",
          resume: s.sessionId ? `zcode --resume ${s.sessionId}` : "首轮运行中，结束后出 sessionId",
        })
      }
    } catch (e) {
      throw new Error(`会话账本读不回：${ledgerFile}（${e.message}）`)
    }
  }
  sessions.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
  return out({
    ok: true,
    carrier,
    ledger: ledgerFile,
    sessions,
    note: "zcode 载体的会话跑在 herdr 窗格里（herdr 里能看到 working/idle，可围观/插手/批权限）；sessionId 是从 zcode 会话库回查的，zcode --resume 可在终端续说（herdr 窗格没了也能救回会话）",
  })
}

async function cmdDoctor(pos, flags) {
  const cfg = loadConfig(flags.config)
  const checks = []

  const binCheck = async (name, args = ["--version"]) => {
    try {
      const { exec } = await import("../src/util.mjs")
      const r = await exec(name, args, { timeout: 30000 })
      return { ok: true, detail: r.stdout.trim().split("\n")[0] }
    } catch (e) {
      return { ok: false, detail: String(e.stderr || e.message).slice(0, 200) }
    }
  }

  const dws = await binCheck(cfg.dws?.bin ?? "dws")
  checks.push({ name: "dws", ...dws })
  const herdr = await binCheck(cfg.herdr?.bin ?? "herdr", ["--version"])
  checks.push({ name: "herdr", ...herdr })

  for (const r of cfg.repos) {
    const dir = expandHome(r.dir)
    if (!fs.existsSync(path.join(dir, ".git"))) {
      checks.push({ name: `repo ${r.repo}`, ok: false, detail: `不是 git 仓库：${dir}` })
      continue
    }
    let base = { ok: false, detail: "" }
    try {
      await git(["rev-parse", "--verify", `refs/remotes/origin/${r.base}`], { cwd: dir })
      base = { ok: true, detail: `origin/${r.base} 存在` }
    } catch {
      base = { ok: false, detail: `没有 origin/${r.base}，换基线或先 fetch` }
    }
    checks.push({ name: `repo ${r.repo}`, ...base, dir })
  }

  if (truthy(flags.start)) {
    const ctx = makeCtx(cfg)
    // 执行载体按配置分流探活：noop 不碰任何前端；zcode 探 CLI 可用；dws 查窗口与登录。
    if (cfg.agent === "noop") {
      checks.push({ name: "执行载体 noop", ok: true, detail: "不碰任何前端，无人真正干活" })
    } else if (cfg.agent === "zcode") {
      try {
        const started = await ctx.session.start()
        checks.push({
          name: "zcode CLI（herdr 窗格）",
          ok: true,
          detail: String(started?.version ?? "") || "可用",
        })
      } catch (e) {
        checks.push({ name: "zcode 载体", ok: false, detail: e.message })
      }
    } else {
      try {
        await ctx.session.start()
        checks.push({ name: "dws 窗口/登录", ok: true, detail: "窗口可用，已登录" })
      } catch (e) {
        checks.push({ name: "dws 窗口/登录", ok: false, detail: e.message })
      }
    }
  }

  // 邮件通道：开了才查（没授权时发信会失败，提前在这里暴露比等合并被卡好）。
  if (cfg.mail?.enabled === true) {
    try {
      const { MailDriver } = await import("../src/mail.mjs")
      const me = await new MailDriver({ bin: cfg.mail.bin }).me()
      checks.push({
        name: "邮件通道",
        ok: true,
        detail: `${me.email || "已授权"}`,
      })
    } catch (e) {
      checks.push({ name: "邮件通道", ok: false, detail: e.message })
    }
  } else {
    checks.push({ name: "邮件通道", ok: true, detail: "未启用（mail.enabled=false）" })
  }

  const ok = checks.every((c) => c.ok)
  out({ ok, checks, config: cfg.configPath || "（用默认值）" })
  if (!ok) process.exitCode = 1
}

async function cmdSession(pos, flags) {
  const cfg = loadConfig(flags.config)
  const action = String(pos[0] ?? "open")
  // foreman session archive <会话名|convId>：归档一条工作/监听会话（router 现役会话拒绝，走 /clear 轮换）。
  if (action === "archive") {
    const target = String(pos[1] ?? strFlag(flags.target) ?? "").trim()
    if (!target) throw new Error("用法：foreman session archive <会话名|convId>")
    const r = await callRaw(await resolvePort(cfg), { id: "cli", cmd: "session archive", target }, 120000)
    if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
    return out({ ok: true, ...r })
  }
  if (action === "history") {
    const target = String(pos[1] ?? strFlag(flags.target) ?? "").trim()
    if (!target) throw new Error("用法：foreman session history <会话名|sess_开头的会话id> [--max-chars <字数>]")
    const r = await callRaw(await resolvePort(cfg), { id: "cli", cmd: "session history", target, maxChars: Number(flags["max-chars"]) || 60000 }, 120000)
    if (!r.ok) throw new Error(`${r.error}：${r.message ?? ""}`)
    return out(r)
  }
  if (action !== "open") throw new Error("用法：foreman session open --role <岗位名> [--task <已存在的task名称>] --repo <worktree绝对路径>|--cwd <普通目录绝对路径> --task-file <任务包绝对路径> [--notify <结论回投会话>]\n       foreman session history <会话名|sess_会话id> [--max-chars <字数>]\n       foreman session archive <会话名|convId>")
  // --task 可选（2026-12-11 用户令）：给了就必须已存在（正交：先 task new，session open 只做关联）。
  const taskName = strFlag(flags.task)
  const r = await callRaw(await resolvePort(cfg), {
    id: "cli", cmd: "session open",
    role: strFlag(flags.role) || "coder",
    task: taskName,
    repo: strFlag(flags.repo),
    cwd: strFlag(flags.cwd),
    taskFile: strFlag(flags["task-file"]),
    name: strFlag(flags.name),
    // 上报发起方：显式 --notify 优先；否则从自己的 HERDR_PANE_ID 解析（谁开的会话，结论报给谁）。
    notifyTo: strFlag(flags.notify) || String(process.env.HERDR_PANE_ID ?? "").trim(),
    cleanEnv: truthy(flags["clean-env"]),
  }, 120000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}

async function cmdSteer(pos, flags) {
  const target = String(pos[0] ?? "").trim()
  const text = strFlag(flags.text) || strFlag(flags.markdown)
  if (!target || !text) throw new Error("用法：foreman steer <会话名|convId> --text <续说内容>")
  const cfg = loadConfig(flags.config)
  const r = await callRaw(await resolvePort(cfg), { id: "cli", cmd: "session steer", target, text }, 120000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}

async function cmdOrch(pos, flags) {
  const cfg = loadConfig(flags.config)
  const action = String(pos[0] ?? "show")
  if (action !== "show") throw new Error("用法：foreman orch show（orch start 已删除：接单自动按单建编排）")
  const port = await resolvePort(cfg)
  const r = await callRaw(port, { id: "cli", cmd: `orch ${action}`, name: flags.name && flags.name !== true ? String(flags.name) : "" }, 600000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}




// foreman build run：目录级构建互斥（2026-12-09 清单 #11）——同一 checkout 里多会话并发
// 构建/全量会互踩（mvn 清 target/classes，跑了一半的全量作废）。长构建/测试用本命令包壳：
// 拿到目录锁才开跑，退出（含 Ctrl-C/失败）自动释放；持锁者死掉由等锁者自动接管。
// 用法：foreman build run --cwd <目录> --cmd "mvn test" [--wait-minutes 90] [--session <会话名>]
async function cmdBuild(pos, flags) {
  const action = String(pos[0] ?? "run")
  if (action !== "run") throw new Error("用法：foreman build run --cwd <目录> --cmd \"<构建/测试命令>\" [--wait-minutes 90] [--session <会话名>]")
  const dir = expandHome(strFlag(flags.cwd) || process.cwd())
  if (!fs.existsSync(dir)) throw new Error(`--cwd 要是存在的目录：${dir}`)
  const cmd = strFlag(flags.cmd)
  if (!cmd) throw new Error('用法：foreman build run --cwd <目录> --cmd "mvn test"')
  const waitRaw = strFlag(flags["wait-minutes"])
  const waitMinutes = waitRaw === "" || Number.isNaN(Number(waitRaw)) ? 90 : Number(waitRaw)
  const holder = {
    pid: process.pid,
    session: strFlag(flags.session) || String(process.env.HERDR_PANE_ID ?? "").trim() || "",
    cmd,
  }
  const { acquireWithWait, release, holderLine } = await import("../src/buildlock.mjs")
  let acquired = null
  const onSig = () => {
    if (acquired) release(dir, holder)
    process.exit(130)
  }
  process.on("SIGINT", onSig)
  process.on("SIGTERM", onSig)
  try {
    acquired = await acquireWithWait(dir, holder, {
      waitMs: Math.max(0, waitMinutes) * 60000,
      onWait: (h) => process.stderr.write(`⏳ 等目录构建锁：${dir} 当前持有者 ${holderLine(h)}\n`),
    })
    process.stderr.write(`🔒 已持目录构建锁：${dir}\n`)
    const child = spawn(cmd, { cwd: dir, stdio: "inherit", shell: true })
    const code = await new Promise((resolve) => child.on("exit", (c, sig) => resolve(c ?? (sig ? 128 + 15 : 1))))
    return out({ ok: code === 0, code })
  } finally {
    if (acquired) release(dir, holder)
  }
}



async function cmdInbox(pos, flags) {
  const action = String(pos[0] ?? "list")
  if (action !== "list") throw new Error("用法：foreman inbox list [--limit <N>]")
  const cfg = loadConfig(flags.config)
  const r = await callRaw(await resolvePort(cfg), { id: "cli", cmd: "inbox list", limit: Number(flags.limit ?? 100) }, 60000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}

async function cmdSend(pos, flags) {
  const cfg = loadConfig(flags.config)
  const type = strFlag(flags.type).toLowerCase()
  if (!["mail", "lark", "feishu", "wechat"].includes(type)) throw new Error("用法：foreman send --type mail|lark|feishu|wechat …")
  const rpc = async () => callRaw(await resolvePort(cfg), {
    id: "cli", cmd: "send", type,
    to: strFlag(flags.to), subject: strFlag(flags.subject), body: strFlag(flags.body),
    sessionId: strFlag(flags["session-id"]) || String(process.env.MCP_VM_CONVERSATION_ID ?? "").trim(),
    chatId: strFlag(flags["chat-id"]), userId: strFlag(flags["user-id"]),
    text: strFlag(flags.text), markdown: strFlag(flags.markdown),
    dedupeKey: strFlag(flags["dedupe-key"]),
  }, 60000)
  // 入箱前的传输层失败自动补试两次（#24：当天 3 次首发失败都要人工重敲）。
  // 只重试「没连上/没入箱」类错误——超时不重试（请求可能已入箱，重发会靠 dedupeKey 才不重复）。
  let r = null
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      r = await rpc()
      lastErr = null
      break
    } catch (e) {
      lastErr = e
      if (/connect|ECONNREFUSED|portFile|服务没|没在跑|not running/i.test(String(e?.message ?? e)) && attempt < 2) {
        await sleep(1500)
        continue
      }
      throw e
    }
  }
  if (lastErr && !r) throw lastErr
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}

async function cmdOutbox(pos, flags) {
  const action = String(pos[0] ?? "list")
  if (!["list", "run"].includes(action)) throw new Error("用法：foreman outbox list|run …")
  const cfg = loadConfig(flags.config)
  const r = await callRaw(await resolvePort(cfg), {
    id: "cli", cmd: `outbox ${action}`,
    limit: Number(flags.limit ?? 100), status: strFlag(flags.status), channel: strFlag(flags.channel),
  }, 300000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}

async function cmdWorker(pos, flags) {
  const action = String(pos[0] ?? "run")
  if (action !== "run") throw new Error("用法：foreman worker run")
  const cfg = loadConfig(flags.config)
  const r = await callRaw(await resolvePort(cfg), { id: "cli", cmd: "worker run" }, 300000)
  if (!r.ok) throw new Error(`${r.error ?? "error"}：${r.message ?? ""}`)
  return out({ ok: true, ...r })
}






// ---- commander 命令树（2026-12-12 起替代手写分发：命令冲突在注册期即报错，help 自动生成）----

const program = new Command()
program
  .name("foreman")
  .description("会话编排 + 常驻服务（会话载体 + herdr）")
  .option("-c, --config <path>", "配置文件路径")
  .option("--no-service", "跳过自动握手与拉起（逃生口）")

// 握手：除 serve / stop / legacy-help 外，所有子命令先确保服务在跑（--no-service 或 service.enabled=false 跳过）。
program.hook("preAction", async (thisCommand, actionCommand) => {
  if (["serve", "stop", "legacy-help"].includes(actionCommand.name())) return
  const opts = thisCommand.opts()
  const noService = opts.service === false
  const cfg = loadConfig(opts.config)
  if (noService || cfg.service?.enabled === false) return
  try {
    await ensureService({ cfg, noService: false })
  } catch (e) {
    const msg = e instanceof ServiceError ? e.message : String(e.message || e)
    process.stderr.write(`✗ foreman 服务没起来：${msg}\n`)
    process.stderr.write(`  手动起：foreman serve\n  看日志：cat ${cfg.service.logFile}\n`)
    process.exit(1)
  }
})

program
  .command("serve")
  .description("前台起服务；--daemon 后台起，父进程等握手成功后返回")
  .option("--daemon", "后台起服务")
  .action((_o, cmd) => cmdServe([], { ...program.opts(), ...cmd.opts() }))

program
  .command("stop")
  .description("收口在跑的服务（服务没起就清理陈旧 pid/port 文件）")
  .action((_o, cmd) => cmdStop([], { ...program.opts(), ...cmd.opts() }))

program
  .command("ping")
  .description("问服务状态")
  .action((_o, cmd) => cmdPing([], { ...program.opts(), ...cmd.opts() }))

program
  .command("roles")
  .description("列出全部岗位：~/.foreman/agents/ 下的 <名称>.md 即岗位")
  .action((_o, cmd) => cmdRoles([], { ...program.opts(), ...cmd.opts() }))

program
  .command("status")
  .description("问服务状态（含 watcher 明细）")
  .action((_o, cmd) => cmdStatus([], { ...program.opts(), ...cmd.opts() }))

const watch = program.command("watch").description("登记监听：收工 task.update 投给归属会话")
watch
  .command("add <target>")
  .description("登记一条监听（target 是会话 id 或侧边栏标题）")
  .option("--notify <target>", "结论回投目标（默认回落 router）")
  .action((target, opts, cmd) => cmdWatch(["add", target], { ...program.opts(), ...cmd.opts() }))
watch
  .command("list")
  .description("看登记")
  .action((_o, cmd) => cmdWatch(["list"], { ...program.opts(), ...cmd.opts() }))
watch
  .command("rm <target>")
  .description("删一条监听")
  .action((target, opts, cmd) => cmdWatch(["rm", target], { ...program.opts(), ...cmd.opts() }))
watch
  .command("poll")
  .description("立刻跑一轮（取证排障用）")
  .action((_o, cmd) => cmdWatch(["poll"], { ...program.opts(), ...cmd.opts() }))

program
  .command("orch")
  .description("看每条编排会话绑了哪些工作会话、最近 steer 了什么")
  .option("--name <名称>", "编排会话名")
  .action((opts, cmd) => cmdOrch(["show"], { ...program.opts(), ...cmd.opts() }))

const session = program.command("session").description("独立工作会话（yolo 不卡审批）：开 / 看历史 / 归档")
session
  .command("open")
  .description("开独立工作会话（收工结论自动进 Inbox 投给发起方）")
  .requiredOption("--role <岗位名>", "岗位=~/.foreman/agents/<岗位名>.md（外置，运行时可加）")
  .option("--task <已存在的task名称>", "关联 task（正交：先 task new --memo <Goal>）")
  .option("--repo <worktree绝对路径>", "worktree 路径（编码岗）")
  .option("--cwd <普通目录绝对路径>", "现成目录（reviewer/researcher/acceptance）")
  .requiredOption("--task-file <任务包绝对路径>", "任务包文件")
  .option("--name <会话名>", "自定义会话名")
  .option("--notify <会话名|convId>", "结论回投目标（默认=发起方）")
  .option("--clean-env", "干净环境起会话")
  .action((opts, cmd) => cmdSession(["open"], { ...program.opts(), ...cmd.opts() }))
session
  .command("history <target>")
  .description("读任意会话历史（researcher 复盘/找优化用）")
  .option("--max-chars <字数>", "转录限长（默认 60000，超长留头尾）", Number)
  .action((target, opts, cmd) => cmdSession(["history", target], { ...program.opts(), ...cmd.opts() }))
session
  .command("archive <target>")
  .description("归档一条工作/监听会话（router 现役会话拒绝，走 /clear 轮换）")
  .action((target, opts, cmd) => cmdSession(["archive", target], { ...program.opts(), ...cmd.opts() }))

program
  .command("steer <会话名|convId>")
  .requiredOption("--text <续说内容>", "续说内容")
  .description("把审查意见等续说给既有工作会话（输入排队立即返回）")
  .action((target, opts, cmd) => cmdSteer([target], { ...program.opts(), ...cmd.opts() }))

program
  .command("report")
  .description("task report 别名：主动把结论推一条进 Inbox（投给发起方）")
  .option("--text <结论>", "结论正文")
  .option("--file <结论文档>", "结论文档路径")
  .option("--session <会话名|convId>", "会话身份（默认从 HERDR_PANE_ID 解析）")
  .action((opts, cmd) => cmdTaskReport([], { ...program.opts(), ...cmd.opts() }))

const task = program.command("task").description("显式 task 账本：一个 task 串多个 agent 会话（Goal 必填，落库重启不失效）")
task
  .command("new <名称>")
  .requiredOption("--memo <Goal 一句话目标>", "Goal（必填）")
  .option("--agent <会话名>", "预绑 agent（可选）")
  .description("创建 task")
  .action((name, opts, cmd) => cmdTask(["new", name], { ...program.opts(), ...cmd.opts() }))
task
  .command("memo <名称>")
  .requiredOption("--text <备忘>", "备忘内容")
  .description("更新 memo（重启不失效）")
  .action((name, opts, cmd) => cmdTask(["memo", name], { ...program.opts(), ...cmd.opts() }))
task
  .command("bind <名称>")
  .option("--agent <会话名>", "要绑的 agent 会话")
  .description("把 agent 绑进 task")
  .action((name, opts, cmd) => cmdTask(["bind", name], { ...program.opts(), ...cmd.opts() }))
task
  .command("unbind <名称>")
  .option("--agent <会话名>", "要解绑的 agent 会话")
  .description("从 task 解绑 agent")
  .action((name, opts, cmd) => cmdTask(["unbind", name], { ...program.opts(), ...cmd.opts() }))
task
  .command("list")
  .option("--state <open|closed>", "按状态过滤")
  .description("列出 task")
  .action((opts, cmd) => cmdTask(["list"], { ...program.opts(), ...cmd.opts() }))
task
  .command("show <名称>")
  .description("看单个 task")
  .action((name, opts, cmd) => cmdTask(["show", name], { ...program.opts(), ...cmd.opts() }))
task
  .command("close <名称>")
  .description("一键收摊：串联关闭全部绑定 agent；memo 留档")
  .action((name, opts, cmd) => cmdTask(["close", name], { ...program.opts(), ...cmd.opts() }))
task
  .command("report")
  .option("--text <结论>", "结论正文")
  .option("--file <结论文档>", "结论文档路径")
  .option("--session <会话名|convId>", "会话身份（默认从 HERDR_PANE_ID 解析）")
  .description("主动把结论推一条进 Inbox（投给发起方；与轮询同源指纹免重）")
  .action((opts, cmd) => cmdTask(["report"], { ...program.opts(), ...cmd.opts() }))

const build = program.command("build").description("目录级构建互斥锁")
build
  .command("run")
  .requiredOption("--cmd <构建/测试命令>", "要包壳执行的命令")
  .option("--cwd <目录>", "目标目录（默认当前目录）")
  .option("--wait-minutes <分钟>", "等锁时长（默认 90 分钟）", Number)
  .option("--session <会话名>", "持有者会话名（默认从 HERDR_PANE_ID 解析）")
  .description("拿目录锁才开跑，退出自动释放；持锁者死掉由等锁者接管")
  .action((opts, cmd) => cmdBuild(["run"], { ...program.opts(), ...cmd.opts() }))

program
  .command("inbox list")
  .option("--limit <N>", "条数（默认 100）", Number)
  .description("看事件、Schedule 与 pending/done/dropped 计数")
  .action((opts, cmd) => cmdInbox(["list"], { ...program.opts(), ...cmd.opts() }))

const send = program.command("send").description("统一外发：邮件 / 飞书 / 微信（经 Outbox 持久投递）")
send.option("--type <mail|lark|feishu|wechat>", "通道").option("--to <邮箱>", "收件人").option("--subject <主题>", "主题").option("--body <正文>", "正文").option("--session-id <会话ID>", "回投会话").option("--chat-id <id>", "会话/发送者 id").option("--user-id <id>", "用户 id").option("--text <正文>", "纯文本").option("--markdown <正文>", "markdown 正文").option("--dedupe-key <键>", "去重键")
  .action((opts, cmd) => cmdSend([], { ...program.opts(), ...cmd.opts() }))

const outbox = program.command("outbox").description("Outbox 队列（Dispatcher 自动消费）")
outbox.command("list").option("--limit <N>", "条数", Number).option("--status <状态>", "状态过滤").option("--channel <通道>", "通道过滤").description("看队列").action((opts, cmd) => cmdOutbox(["list"], { ...program.opts(), ...cmd.opts() }))
outbox.command("run").description("手动让 Dispatcher 消费一轮（排障用）").action((opts, cmd) => cmdOutbox(["run"], { ...program.opts(), ...cmd.opts() }))

program.command("worker run").description("手动让 Worker 消费一轮（排障用）").action((_o, cmd) => cmdWorker(["run"], { ...program.opts(), ...cmd.opts() }))

program
  .command("service restart")
  .option("--safe", "无在跑会话才重启（有就拒绝并列出会话名）")
  .option("--wait", "等安全窗口自动重启")
  .option("--timeout <分钟>", "等安全窗口的时长（默认 120 分钟）", Number)
  .description("重启服务")
  .action((opts, cmd) => cmdService(["restart"], { ...program.opts(), ...cmd.opts() }))

program
  .command("tasks")
  .option("--json", "输出 JSON")
  .description("已分配会话的实时状态与父子树")
  .action((opts, cmd) => cmdTasks([], { ...program.opts(), ...cmd.opts() }))

program
  .command("sessions")
  .description("zcode 载体会话账本：名字/状态/回复尾部 + zcode --resume 打开命令")
  .action((_o, cmd) => cmdSessions([], { ...program.opts(), ...cmd.opts() }))

program
  .command("doctor")
  .option("--start", "顺带探活执行载体")
  .description("体检：dws/herdr/仓库基线/邮件通道")
  .action((opts, cmd) => cmdDoctor([], { ...program.opts(), ...cmd.opts() }))

program
  .command("legacy-help")
  .description("旧版完整说明（执行载体 / 主智能体来源 / 测试环境）")
  .action(() => process.stdout.write(HELP))

// 裸调用（无子命令）= 打 commander 帮助
program.action(() => program.outputHelp())

program.parseAsync(process.argv).catch((e) => {
  process.stderr.write(`✗ ${e.message}
`)
  process.exit(1)
})
