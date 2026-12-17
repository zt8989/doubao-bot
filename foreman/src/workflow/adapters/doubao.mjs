// 豆包（dws）会话适配器：所有「豆包才有的事」都收在这里，workflow 不再直接碰 dws。
//
// 收进来的豆包特殊性：
// - 单实例桌面窗口：同时只有一条前台会话，派新会话前要看被监听的会话是不是还在跑（window-busy）；
// - 读状态会切窗口：优先用 runningMap() 读侧边栏，只有没在跑的才逐条 status；
// - 通知会话用 open --no-wait 新建（openNew），执行会话用 open / send；
// - 归档 = dws archive（会留一份 markdown 存档，不是删除）。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DwsDriver } from "../../dwsdrv.mjs"
import { expandHome } from "../../util.mjs"

// dws 的会话账本路径：cfg.dws.stateFile > ~/.dws/config.json 的 stateFile（相对配置目录）> ~/.dws/state.json。
function dwsLedgerFile(cfg = {}) {
  const explicit = String(cfg?.dws?.stateFile ?? "").trim()
  if (explicit) return path.resolve(expandHome(explicit))
  const cfgFile = path.join(os.homedir(), ".dws", "config.json")
  try {
    const raw = JSON.parse(fs.readFileSync(cfgFile, "utf8"))
    const sf = String(raw?.stateFile ?? "").trim()
    if (sf) return path.resolve(path.dirname(cfgFile), expandHome(sf))
  } catch {}
  return path.join(os.homedir(), ".dws", "state.json")
}

export class DoubaoSessionAdapter {
  constructor({ driver = null, cfg = {}, log = () => {} } = {}) {
    this.driver = driver ?? new DwsDriver({ bin: cfg.dws?.bin ?? "dws", mode: cfg.dws?.mode ?? "local", model: cfg.dws?.model ?? "auto", log })
    this.cfg = cfg
    this.log = log
    this.capabilities = { singleInstance: true }
  }

  // ---- SessionAdapter 契约 ----
  openExecution({ name, repo = "", prompt }) {
    return this.driver.open({ name, repo, prompt })
  }

  resumeExecution({ name, prompt }) {
    return this.driver.send(name, prompt)
  }

  deliver({ name, prompt, noWait = true }) {
    return this.driver.openNew({ name, prompt, noWait })
  }

  // 兼容旧调用面（orchestrator / 既有测试直接当 DwsDriver 用）：语义与上面的契约方法一一对应。
  open(args) {
    return this.openExecution(args)
  }

  send(name, prompt) {
    return this.resumeExecution({ name, prompt })
  }

  openNew(args) {
    return this.deliver(args)
  }

  status(target) {
    return this.driver.status(target)
  }

  async info(target) {
    const info = await this.driver.info(target)
    // 契约通用 message：running 由 status 补（豆包无账本，读一次状态换算），Chat 页免猜。
    const status = await this.driver.status(target).catch(() => null)
    return { ...info, running: status?.streaming === true }
  }

  notify(target, text) {
    return this.driver.notify(target, text)
  }

  // steer：往编排会话里插工作会话的状态更新 / 失败续跑指令，不打断它当前那一轮。
  steer(target, text) {
    return this.driver.steer(target, text)
  }

  // queue：router agent巡检排到当前轮次之后，避免插入同一轮造成重复检查。
  queue(target, text) {
    return this.driver.queue(target, text)
  }

  runningMap() {
    return this.driver.runningMap()
  }

  archive(target) {
    return this.driver.archive(target)
  }

  // 会话账本（foreman sessions 用）：读 dws 账本文件，附 dws 载体的续说命令。
  sessions() {
    const file = dwsLedgerFile(this.cfg)
    const sessions = []
    if (fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8"))
        for (const s of Object.values(data.sessions ?? {})) {
          const reply = s.reply ?? {}
          const finished = reply.finished !== false
          const status = finished ? (reply.status && reply.status !== "Success" ? "error" : "done") : "running"
          const name = String(s.name ?? "")
          sessions.push({
            name,
            convId: String(s.convId ?? ""),
            sessionId: String(s.convId ?? ""),
            status,
            error: String(reply.error ?? ""),
            replyTail: String(reply.tail ?? reply.head ?? "").slice(-300),
            updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : "",
            resume: name ? `dws send "${name}" "<续说内容>"` : "",
          })
        }
      } catch (e) {
        throw new Error(`会话账本读不回：${file}（${e.message}）`)
      }
    }
    sessions.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
    return {
      source: file,
      sessions,
      note: "豆包载体的会话由 dws 账本记录（单实例窗口）；续说用 dws send <会话名> \"<续说内容>\"",
    }
  }

  // start：连接/检查窗口与登录态（doctor --start 用），透传驱动。
  start() {
    return this.driver.start()
  }

  // ---- 豆包特有的护栏 ----
  // 被监听的会话里还在跑的那些：单实例下这时候开新会话必然失败或写错会话。
  async busyWatchers(watcherIds = []) {
    if (typeof this.driver.runningMap !== "function") return []
    const sidebar = await this.runningMap()
    return watcherIds.filter((id) => sidebar?.[id]?.running)
  }

  // ---- 生命周期 ----
  // 归档不再挂在 pr.merged 上顺手做：archive 节点自己调 archive()，
  // 节点被暂停或没有 target 时就不归档，别的节点照走。
  async on() {}
}
