// zcode（ZCode CLI）会话适配器：所有「zcode 才有的事」都收在这里，workflow 不直接碰 zcode/herdr CLI。
//
// 载体：zcode TUI 常驻 herdr 窗格。openExecution/send 阻塞到这轮跑完（pane run 投递 + 轮询
// herdr 状态机）；通知/steer 投进 TUI 输入框自动排队、立即返回；无单实例窗口，可并行多张单；
// 会话可被人在 herdr 里围观/插手/批权限。名字/伪 id/paneId 的互查与会话账本都在驱动层（zcodedrv）。
import fs from "node:fs"
import { ZcodeHerdrDriver, defaultLedgerPath } from "../../zcodedrv.mjs"

export class ZcodeSessionAdapter {
  constructor({ cfg = {}, log = () => {} } = {}) {
    const z = cfg.zcode ?? {}
    this.cfg = cfg
    this.log = log
    const ledger = String(z.ledger ?? "").trim() || defaultLedgerPath(cfg)
    this.driver = new ZcodeHerdrDriver({ herdrBin: cfg.herdr?.bin ?? "herdr", bin: z.bin ?? "", tuiBin: z.tuiBin ?? "", mode: z.mode, fallbackDir: z.fallbackDir, socketPath: z.socketPath ?? "", cleanEnv: z.cleanEnv === true, idleExitSeconds: z.idleExitSeconds, routerIdleExitSeconds: z.routerIdleExitSeconds, ledger, log })
    this.capabilities = { singleInstance: false }
  }

  // ---- SessionAdapter 契约 ----
  openExecution({ name, repo = "", prompt } = {}) {
    return this.driver.open({ name, repo, prompt })
  }

  resumeExecution({ name, prompt } = {}) {
    return this.driver.send(name, prompt)
  }

  deliver({ name, prompt, noWait = true, repo = "", plainCwd = false, cleanEnv = false } = {}) {
    return this.driver.openNew({ name, prompt, noWait, repo, plainCwd, cleanEnv })
  }

  status(target) {
    return this.driver.status(target)
  }

  info(target) {
    return this.driver.info(target)
  }

  // 任意会话历史（researcher 会话分析用）：直读 zcode 会话库转录；其他载体没有此能力。
  history(target, opts = {}) {
    return this.driver.history(target, opts)
  }

  // 最后一轮结论原文（2026-12-10 通知改造，zcode 独有能力）：会话库直读，读不到给空串，
  // 调用方回落 info().lastReply。其他载体（dws 等）没有此方法，service 用可选调用。
  finalReply(target) {
    return this.driver.finalReply(target)
  }

  notify(target, text) {
    return this.driver.notify(target, text)
  }

  steer(target, text) {
    return this.driver.steer(target, text)
  }

  queue(target, text) {
    return this.driver.queue(target, text)
  }

  runningMap() {
    return this.driver.runningMap()
  }

  archive(target) {
    return this.driver.archive(target)
  }

  // 进程存活视图：herdr 当前还挂着 agent 的 pane 集合（读不到给 null）。
  livePaneIds() {
    return this.driver.livePaneIds()
  }

  // 会话账本（foreman sessions 用）：读驱动账本文件，附 zcode 载体的续说命令。
  sessions() {
    const ledgerFile = this.driver.ledger.file || ""
    const sessions = []
    if (ledgerFile && fs.existsSync(ledgerFile)) {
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
    return {
      source: ledgerFile,
      sessions,
      note: "zcode 载体的会话跑在 herdr 窗格里（可围观/插手/批权限）；zcode --resume <sessionId> 可在终端续说（herdr 窗格没了也能救回会话）",
    }
  }

  // start：doctor --start 用——查 herdr 版本/server/runtime/插件四项。
  start() {
    return this.driver.start()
  }

  // ---- 兼容旧调用面（orchestrator / 既有代码直接当 DwsDriver 用） ----
  open(args) {
    return this.openExecution(args)
  }

  send(name, prompt) {
    return this.resumeExecution({ name, prompt })
  }

  openNew(args) {
    return this.deliver(args)
  }

  // ---- zcode 没有的东西 ----
  // 无单实例护栏：zcode 是 CLI，随便并行。
  async busyWatchers() {
    return []
  }

  async on() {}
}
