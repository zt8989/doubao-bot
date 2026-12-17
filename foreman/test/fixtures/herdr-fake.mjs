#!/usr/bin/env node
// 假 herdr CLI：模拟 herdr 0.9.5 的 agent/pane JSON 面，供 zcodedrv 的 herdr 驱动测试用。
// 状态存 HERDR_FAKE_STATE 指定的 JSON 文件；轮次时长 HERDR_FAKE_WORK_MS（默认 1200ms）；
// HERDR_FAKE_BLOCK=1 时轮次永远 blocked（测权限拦截）。
// HERDR_FAKE_GONE_MS=N：轮次开始 N ms 后 agent 注销（registered=false，模拟 TUI 进程退出）。
// 支持的子命令：--version / status server / workspace create|close / pane run|read|send-keys|process-info /
// report-agent / agent get|list。轮次完成靠 agent get 时按时间翻转 working→idle 并推 seq。
// waitFinished 的 status 轮询与驱动轮询会并发调 CLI：读改写必须拿锁串行，否则互相覆盖丢提交。
import fs from "node:fs"
import { spawn } from "node:child_process"

const stateFile = process.env.HERDR_FAKE_STATE
if (!stateFile) {
  console.error("HERDR_FAKE_STATE not set")
  process.exit(2)
}
const WORK_MS = Number(process.env.HERDR_FAKE_WORK_MS ?? 1200)
const LOCK = `${stateFile}.lock`
const args = process.argv.slice(2)

function acquire() {
  const t0 = Date.now()
  while (Date.now() - t0 < 5000) {
    try {
      fs.mkdirSync(LOCK)
      return
    } catch (e) {
      if (e?.code !== "EEXIST") return
      try {
        if (Date.now() - fs.statSync(LOCK).mtimeMs > 3000) fs.rmSync(LOCK, { recursive: true, force: true })
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
    }
  }
}

function release() {
  try {
    fs.rmSync(LOCK, { recursive: true, force: true })
  } catch {}
}

function load() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"))
  } catch {
    return { seq: 0, panes: {} }
  }
}

function save(s) {
  const tmp = `${stateFile}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(s))
  fs.renameSync(tmp, stateFile)
}

function out(obj) {
  console.log(JSON.stringify(obj))
}

// 轮次文本：普通 prompt 原样回显；「请先完整阅读文件 <path>」类 prompt 读文件内容一起回。
function replyFor(text) {
  const t = String(text ?? "")
  const m = /文件\s+(\S+)\s+中的全部指令/.exec(t)
  if (m) {
    let content = ""
    try {
      content = fs.readFileSync(m[1], "utf8").slice(0, 120)
    } catch {}
    return `reply(attach): ${content}`
  }
  return `reply(${t.slice(0, 60)})`
}

// pane 里的 TUI 进程：默认不起真进程（只抬账面）；HERDR_FAKE_TUI_PROC=1 时空闲退进程用例
// 才 spawn 一个真长驻子进程，让驱动 SIGTERM 能真杀掉（pid 活死用 kill(pid, 0) 判）。
function spawnTuiProc() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
  child.unref()
  return child.pid
}

function tuiAlive(p) {
  if (!p?.launched) return false
  if (!p.tuiPid) return true // 账面模式：没有真进程，当活着
  try {
    process.kill(p.tuiPid, 0)
    return true
  } catch {
    return false
  }
}

function completeIfDue(p, now = Date.now()) {
  if (p.status === "working" && p.workingSince && now - p.workingSince >= WORK_MS) {
    if (process.env.HERDR_FAKE_BLOCK === "1") return
    p.status = "idle"
    p.seq += 2
    p.replies.push(replyFor(p.prompts.at(-1) ?? ""))
    // 工单 #12：HERDR_FAKE_BG_SCREEN=1 模拟「turn 已结束、后台 exec 还在跑」——
    // 插件按 Stop hook 报 idle，但 TUI Activity 区渲染 in background（真实 zcode 行为）。
    if (process.env.HERDR_FAKE_BG_SCREEN === "1") p.screen.push(" Activity · 1 in background · /tasks")
  }
  // HERDR_FAKE_GONE_MS：working 一段时间后 agent 消失（模拟 TUI 退出、注册丢失）。
  const goneMs = Number(process.env.HERDR_FAKE_GONE_MS ?? 0)
  if (goneMs > 0 && p.status === "working" && p.workingSince && now - p.workingSince >= goneMs) {
    p.registered = false
    p.status = "unknown"
  }
}

let exitCode = 0
acquire()
try {
  const state = load()
  const [cmd, ...rest] = args

  if (cmd === "--version" || cmd === "-V") {
    console.log("herdr 0.9.5")
  } else if (cmd === "status") {
    console.log("status: running\nversion: 0.9.5")
  } else if (cmd === "workspace" && rest[0] === "create") {
    state.seq += 1
    const pane = `ws${state.seq}:p1`
    state.panes[pane] = { launched: false, registered: false, status: "unknown", seq: 0, prompts: [], replies: [], screen: [] }
    save(state)
    out({ id: "cli:workspace:create", result: { workspace: { workspace_id: `ws${state.seq}`, label: "x" }, root_pane: { pane_id: pane, agent_status: "unknown" } } })
  } else if (cmd === "workspace" && rest[0] === "close") {
    const ws = rest[1]
    for (const p of Object.keys(state.panes)) {
      if (p.startsWith(`${ws}:`)) delete state.panes[p]
    }
    save(state)
    out({ id: "cli:workspace:close", result: { type: "ok" } })
  } else if (cmd === "pane" && rest[0] === "run") {
    const pane = rest[1]
    const text = rest.slice(2).join(" ")
    const p = state.panes[pane]
    // 启动命令（首启或空闲退进程后再拉起）：环境前缀带 HERDR_ENV=1；否则是给 TUI 的 prompt。
    const isLaunch = Boolean(!p?.launched || /^env (?:-i )?.*HERDR_ENV=1/.test(text))
    if (!p) {
      out({ error: { code: "pane_not_found", message: "no such pane" } })
    } else if (isLaunch) {
      // 记下启动命令行（测 --mode/--resume 拼装），摆 TUI 就绪画面
      const oldScreen = p.screen ?? []
      p.launched = true
      p.launchCmd = text
      p.registered = false
      p.status = "idle"
      p.workingSince = 0
      p.prompts = []
      p.replies = []
      p.readyAt = Date.now() + Number(process.env.HERDR_FAKE_READY_DELAY_MS ?? 0)
      p.screen = ["Ask a task about this workspace", "◈ fake/glm ─ ◉ build ─ ctx 100%"]
      p.splashPrev = oldScreen.slice(-3) // 模拟重启时旧屏页脚还在滚屏里
      p.tuiPid = process.env.HERDR_FAKE_TUI_PROC === "1" ? spawnTuiProc() : 0
      p.tuiLaunches = (p.tuiLaunches ?? 0) + 1
      save(state)
      out({ id: "cli:pane:run", result: { type: "ok" } })
    } else {
      p.prompts.push(text)
      // HERDR_FAKE_BLOCK=1 模拟权限对话框卡住，测 agent_blocked 路径
      p.status = process.env.HERDR_FAKE_BLOCK === "1" ? "blocked" : "working"
      p.workingSince = Date.now()
      p.seq += 1
      save(state)
      out({ id: "cli:pane:run", result: { type: "ok" } })
    }
  } else if (cmd === "pane" && rest[0] === "read") {
    const p = state.panes[rest[1]]
    if (!p) {
      console.error("no such pane")
      exitCode = 1
    } else {
      // 启动画面期：保留旧屏尾部滚屏（含旧页脚）+ 启动画面两行，整屏能匹配到旧页脚但末尾不是就绪页脚
      const launching = p.readyAt && Date.now() < p.readyAt
      const lines = !p.launched || !tuiAlive(p)
        ? ["(shell)"]
        : launching
          ? [...(p.splashPrev ?? []), "正在启动 ZCode…", " 按 Ctrl+C 取消"]
          : [...p.screen]
      for (let i = 0; i < p.prompts.length; i++) {
        lines.push(`› ${p.prompts[i].slice(0, 40)}`)
        if (p.replies[i]) lines.push(p.replies[i])
      }
      // 干活的 pane 视口底部常驻 spinner（真实 TUI 形态，屏幕检测靠它区分 working/idle）；
      // stale 模式模拟「插件漏报收工」：内部轮次早已结束，屏幕看起来就是 idle，无 spinner。
      // busyScreen 模拟 2026-12-09 验收假收工事故形态：无 braille spinner、页脚常驻，
      // 只有计时表盘（26 分钟时表盘已走到 🕆）和 thinking 指示能证明在跑。
      // birthScreen 模拟同日 researcher-1030 事故：刚起 0 tokens 的出生画面（长得和 idle 一样，
      // 但首条 prompt 还没跑出结果，绝不能判收工）。
      if (p.status === "working" && process.env.HERDR_FAKE_STALE_WORKING !== "1") {
        lines.push(process.env.HERDR_FAKE_BUSY_SCREEN === "1"
          ? "◇ Thinking · active\n thinking… ── [ 🕕 26m 30s ]"
          : "⠋ 处理中… [ 🕐 0m 1s ]")
      }
      if (process.env.HERDR_FAKE_BIRTH_SCREEN === "1") {
        lines.push("◈ fake/glm ─ ◉ yolo ─ ⚡ high ─ ctx 100% left ─ session 0 tokens")
      }
      console.log(lines.slice(-Number(rest.at(-1) ?? 12)).join("\n"))
    }
  } else if (cmd === "pane" && rest[0] === "process-info") {
    const idx = rest.indexOf("--pane")
    const pane = idx > 0 ? rest[idx + 1] : ""
    const p = state.panes[pane]
    const SHELL_PID = 999999999
    const alive = Boolean(tuiAlive(p) && p?.tuiPid)
    out({
      id: "cli:pane:process_info",
      result: {
        type: "pane_process_info",
        process_info: {
          pane_id: pane,
          shell_pid: SHELL_PID,
          foreground_process_group_id: alive ? p.tuiPid : SHELL_PID,
          foreground_processes: alive
            ? [{ pid: p.tuiPid, argv: ["node", "/tmp/fake/zcode.cjs"], argv0: "node", cmdline: "node /tmp/fake/zcode.cjs --mode yolo", cwd: "/tmp", name: "node" }]
            : [{ pid: SHELL_PID, argv: ["-zsh"], argv0: "zsh", cmdline: "-zsh", cwd: "/tmp", name: "zsh" }],
        },
      },
    })
  } else if (cmd === "pane" && rest[0] === "send-keys") {
    const p = state.panes[rest[1]]
    if (p && rest[2] === "escape" && p.status === "working") {
      p.status = "idle"
      p.seq += 1
      p.stopped = true
      save(state)
    }
  } else if (cmd === "pane" && rest[0] === "report-agent") {
    const p = state.panes[rest[1]]
    if (p) {
      if (!p.agent) p.seq += 1
      p.agent = "zcode"
      p.registered = true
      const sidIdx = rest.indexOf("--agent-session-id")
      if (sidIdx > 0) p.sessionId = rest[sidIdx + 1]
      save(state)
    }
    out({ id: "cli:pane:report-agent", result: { type: "ok" } })
  } else if (cmd === "agent" && rest[0] === "get") {
    const p = state.panes[rest[1]]
    if (!p || !p.registered || !tuiAlive(p)) {
      out({ error: { code: "agent_not_found", message: "agent target not found" } })
    } else {
      completeIfDue(p)
      // HERDR_FAKE_STALE_WORKING=1：轮次完成后 agent get 仍报 working（模拟插件漏报收工迁移）。
      const stale = process.env.HERDR_FAKE_STALE_WORKING === "1" && p.status === "idle"
      save(state)
      out({ id: "cli:agent:get", result: { agent: { pane_id: rest[1], agent: "zcode", agent_status: stale ? "working" : p.status, state_change_seq: p.seq, cwd: "/tmp/repo-a" } } })
    }
  } else if (cmd === "agent" && rest[0] === "list") {
    const agents = []
    for (const [pane, p] of Object.entries(state.panes)) {
      if (p.registered && tuiAlive(p)) {
        completeIfDue(p)
        agents.push({ pane_id: pane, agent: "zcode", agent_status: p.status })
      }
    }
    save(state)
    out({ id: "cli:agent:list", result: { agents } })
  } else {
    console.error(`herdr-fake: unknown args ${JSON.stringify(args)}`)
    exitCode = 2
  }
} finally {
  release()
}
process.exit(exitCode)
