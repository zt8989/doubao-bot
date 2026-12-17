// herdr server socket API 客户端（feat/herdr-core，2026-12-10）：
// 直连 ~/.config/herdr/herdr.sock 的「新行分隔 JSON」协议，替代高频 spawn herdr CLI。
//
// 协议要点（herdr 0.9.5 socket-api 文档 + 本机实测）：
//   · 请求 {"id","method","params"}，一行一条；响应回显同 id，{"id","result"} 或 {"id","error":{"code","message"}}
//   · ping → {"result":{"type":"pong","version","protocol","capabilities"}}
//   · agent.list / agent.get(target) / agent.read(target,source,lines,format)
//   · agent.prompt(target,text[,wait]) —— 原子提交；agent 处于 blocked 时回 error code=agent_blocked 不发输入
//   · agent.wait(target,until,timeout_ms) —— server 侧事件驱动等待
//   · session.snapshot —— 一次性全量对账
//   · events.subscribe(subscriptions) —— 独立连接：首行 ack，此后推送事件帧；
//     溢出回 error code=events_lost 并断开，恢复=重订阅 + session.snapshot 对账
//   · 连接语义：普通 RPC 一个连接只服务一个请求，服务端响应后即关闭该连接（2026-12-10 实测）
//
// 停用/降级：socket 不存在、连接失败、协议错都抛 code="herdr_core_unavailable"，
// 调用方（zcodedrv 热路径）据此回落 herdr CLI，无需开关。
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { expandHome } from "./util.mjs"

export class HerdrCoreError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.code = extra.code ?? "herdr_core_unavailable"
    this.details = extra.details ?? {}
  }
}

// socket 路径解析：显式传入 > HERDR_SOCKET_PATH > HERDR_SESSION > 默认会话。
export function resolveSocketPath(explicit = "") {
  const envExplicit = String(process.env.HERDR_SOCKET_PATH ?? "").trim()
  const chosen = String(explicit ?? "").trim() || envExplicit
  if (chosen) return expandHome(chosen)
  const session = String(process.env.HERDR_SESSION ?? "").trim()
  if (session) return expandHome(`~/.config/herdr/sessions/${session}/herdr.sock`)
  return expandHome("~/.config/herdr/herdr.sock")
}

const CONNECT_TIMEOUT_MS = 5000
const RECONNECT_BASE_MS = 250
const RECONNECT_MAX_MS = 8000

// feed 帧归一（2026-12-17 探针实测两种帧形）：
//   · 状态推送：顶层 {type:"pane.agent_status_changed",pane_id,agent_status,state_change_seq}
//   · 其他事件：包裹帧 {event:"pane_closed",data:{pane_id,type:"pane_closed",workspace_id}}
//     ——按旧解析 pane.closed 分支从未命中过（缓存清不掉、回调收不到）。
// 统一拆包，type 的下划线拼写归一成点号（pane_closed → pane.closed）。
export function normalizeFeedEvent(e) {
  const raw = e && typeof e.event === "string" && e.data && typeof e.data === "object" ? e.data : e ?? {}
  return {
    type: String(raw.type ?? "").replace(/_/g, "."),
    paneId: String(raw.pane_id ?? ""),
    status: String(raw.agent_status ?? ""),
    seq: Number(raw.state_change_seq ?? 0),
  }
}

export class HerdrCoreClient {
  constructor({ socketPath = "", log = () => {} } = {}) {
    this.socketPathExplicit = String(socketPath ?? "").trim()
    this.log = log
    this.seq = 0
    this.failingUntil = 0 // 连续失败后的短暂熔断窗口，免得每轮 poll 都白连一次
    this.activeSubs = new Set() // 存活的事件订阅（各自持独立长连接）
  }

  #path() {
    return resolveSocketPath(this.socketPathExplicit)
  }

  available() {
    try {
      return fs.existsSync(this.#path())
    } catch {
      return false
    }
  }

  #fail(message, code = "herdr_core_unavailable", details = {}) {
    return new HerdrCoreError(`herdr socket：${message}`, { code, details })
  }

  #trip() {
    this.failingUntil = Date.now() + RECONNECT_BASE_MS + Math.floor(Math.random() * RECONNECT_BASE_MS)
  }

  // 单次 RPC = 一条独立连接（服务端响应后即关连接）。连接开销仍远低于 spawn 一个 CLI 进程。
  async call(method, params = {}, { timeoutMs = 15000 } = {}) {
    const now = Date.now()
    if (now < this.failingUntil) {
      throw this.#fail(`熔断窗口内（${Math.ceil((this.failingUntil - now) / 1000)}s 后重试）`)
    }
    const p = this.#path()
    if (!p || !fs.existsSync(p)) {
      this.#trip()
      throw this.#fail(`socket 不存在：${p || "（未解析到）"}`)
    }
    const id = `fc_${++this.seq}_${Date.now()}`
    return await new Promise((resolve, reject) => {
      let settled = false
      let buffer = ""
      const socket = net.connect(p)
      const done = (fn, arg) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeAllListeners()
        try {
          socket.destroy()
        } catch {}
        fn(arg)
      }
      const timer = setTimeout(() => {
        this.#trip()
        done(reject, this.#fail(`${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      socket.once("connect", () => {
        socket.write(`${JSON.stringify({ id, method, params })}\n`)
      })
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let idx
        while ((idx = buffer.indexOf("\n")) >= 0 && !settled) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          let msg
          try {
            msg = JSON.parse(line)
          } catch {
            continue // 噪声行丢弃，等服务端关连接
          }
          if (msg.id !== id) continue
          if (msg.error) {
            const err = msg.error ?? {}
            done(reject, new HerdrCoreError(String(err.message ?? "herdr socket 返回 error"), {
              code: String(err.code ?? "herdr_core_error"),
              details: err,
            }))
          } else {
            done(resolve, msg.result ?? {})
          }
          return
        }
      })
      socket.once("error", (e) => {
        this.#trip()
        done(reject, this.#fail(`连接失败：${e.message}`))
      })
      socket.once("close", () => {
        if (!settled) {
          this.#trip()
          done(reject, this.#fail(`${method}：连接在响应前被关闭`))
        }
      })
    })
  }

  async ping() {
    const r = await this.call("ping", {}, { timeoutMs: 5000 })
    return r?.type === "pong" ? r : null
  }

  async agentList() {
    const r = await this.call("agent.list", {})
    return Array.isArray(r?.agents) ? r.agents : []
  }

  async agentGet(target) {
    const r = await this.call("agent.get", { target })
    return r?.agent ?? null
  }

  // 屏幕读取：与 CLI `pane read --source recent --lines N` 对齐，返回纯文本。
  // 响应形状实测：{"type":"pane_read","read":{pane_id,...,"text"}}
  async agentRead(target, { source = "recent", lines = 120, format = "text" } = {}) {
    const r = await this.call("agent.read", { target, source, lines, format })
    return String(r?.read?.text ?? r?.text ?? r?.content ?? (typeof r === "string" ? r : ""))
  }

  // 原子提交：agent 处于 blocked 时 server 回 error code=agent_blocked，不投输入。
  async agentPrompt(target, text, { wait = undefined, timeoutMs = 60000 } = {}) {
    const params = { target, text }
    if (wait) params.wait = wait
    return await this.call("agent.prompt", params, { timeoutMs })
  }

  async agentWait(target, { until = "done", timeoutMs = 60000 } = {}) {
    return await this.call("agent.wait", { target, until, timeout_ms: timeoutMs }, { timeoutMs: timeoutMs + 5000 })
  }

  async sendKeys(target, keys) {
    return await this.call("agent.send_keys", { target, keys }, { timeoutMs: 10000 })
  }

  async sessionSnapshot() {
    return await this.call("session.snapshot", {}, { timeoutMs: 20000 })
  }

  // 事件常驻 feed（feat/herdr-core 阶段二）：长连接订阅 + 断线自动重订阅（指数退避）。
  // subscriptions 可传函数（每次尝试现算——清单里的死条目由 onError 剪枝后即时免退避重试）。
  // 每次重连成功先回调 onRecover（调用方做 session.snapshot 对账），此后推送帧走 onEvent。
  // 幂等：已有 feed 时直接返回。close 用返回对象的 .close()。
  ensureEventFeed({ subscriptions = [{ type: "pane.agent_status_changed" }], onEvent = () => {}, onRecover = () => {}, onError = null } = {}) {
    if (this.feed) return this.feed
    const feed = { closed: false, attempts: 0, subscriptions, onEvent, onRecover, onError, sock: null, client: this }
    this.feed = feed
    const run = async () => {
      while (!feed.closed) {
        const subs = typeof feed.subscriptions === "function" ? feed.subscriptions() : feed.subscriptions
        let immediate = false
        try {
          await this.#feedOnce({ ...feed, subscriptions: subs })
          feed.attempts = 0
        } catch (e) {
          // #feedOnce 退出=连接断开或订阅被拒：清退避后重连
          this.log?.(`herdr feed 断开（第 ${feed.attempts + 1} 次）：${e.message}`)
          if (typeof feed.onError === "function") {
            try {
              immediate = feed.onError(e) === true
            } catch {}
          }
        }
        if (feed.closed) break
        feed.attempts++
        const delay = immediate ? 0 : Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** feed.attempts)
        if (delay > 0) await new Promise((r) => {
          const t = setTimeout(r, delay)
          t.unref?.()
        })
      }
    }
    run().catch((e) => console.error(`[dbg] run() 终止：${e?.stack || e}`))
    feed.close = () => {
      feed.closed = true
      try {
        feed.sock?.destroy()
      } catch {}
      this.feed = null
    }
    return feed
  }

  // feed 的单次连接：ack 后常驻推送；断开/ack 失败抛错交给重连循环。
  #feedOnce(feed) {
    this.log?.(`feed 尝试连接：${this.#path()}`)
    return new Promise((resolve, reject) => {
      const p = this.#path()
      if (!p || !fs.existsSync(p)) {
        reject(this.#fail(`socket 不存在：${p || "（未解析到）"}`))
        return
      }
      const subId = `feed_${++this.seq}_${Date.now()}`
      let buffer = ""
      let acked = false
      const subSock = net.connect(p)
      subSock.unref?.()
      feed.sock = subSock
      const finish = (err) => {
        if (feed.sock !== subSock) return
        feed.sock = null
        try {
          subSock.destroy()
        } catch {}
        err ? reject(err) : resolve()
      }
      const ackTimer = setTimeout(() => finish(new HerdrCoreError("feed ack 超时", { code: "ack_timeout" })), 10000)
      ackTimer.unref?.()
      subSock.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        let idx
        while ((idx = buffer.indexOf("\n")) >= 0 && feed.sock === subSock) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          let msg
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if (!acked) {
            acked = true
            clearTimeout(ackTimer)
            if (msg.error) {
              finish(new HerdrCoreError(String(msg.error.message ?? "feed 订阅被拒"), {
                code: String(msg.error.code ?? "events_lost"),
              }))
              return
            }
            feed.attempts = 0
            try {
              feed.onRecover()
            } catch {}
            continue
          }
          if (msg.error) {
            // ack 之后的 error 帧（如 events_lost）：断开连接交重连循环（重连成功即对账）
            finish(new HerdrCoreError(String(msg.error.message ?? "feed 收到错误帧"), {
              code: String(msg.error.code ?? "events_lost"),
            }))
            return
          }
          try {
            feed.onEvent(msg)
          } catch (e) {
            this.log?.(`herdr socket feed 回调异常：${e.message}`)
          }
        }
      })
      subSock.on("error", (e) => {
        clearTimeout(ackTimer)
        finish(e)
      })
      subSock.on("close", () => {
        clearTimeout(ackTimer)
        finish(new HerdrCoreError("feed 连接关闭", { code: "feed_closed" }))
      })
      subSock.write(`${JSON.stringify({ id: subId, method: "events.subscribe", params: { subscriptions: feed.subscriptions } })}\n`)
    })
  }

  // 事件订阅：独立长连接。ack 帧确认后推送事件帧走 onEvent；
  // events_lost / 连接断开 → 调 onLost（调用方重订阅并做 snapshot 对账）。
  subscribe(subscriptions, { onEvent = () => {}, onLost = () => {}, ackTimeoutMs = 10000 } = {}) {
    const subId = `sub_${++this.seq}_${Date.now()}`
    const sub = { subscriptions, onEvent, onLost, id: subId, closed: false }
    this.activeSubs.add(sub)
    ;(async () => {
      try {
        const p = this.#path()
        if (!p || !fs.existsSync(p)) throw this.#fail(`socket 不存在：${p || "（未解析到）"}`)
        const subSock = net.connect(p)
        subSock.unref?.()
        subSock.setNoDelay(true)
        let buffer = ""
        let acked = false
        const ackTimer = setTimeout(() => {
          if (!acked) this.#lose(sub, subSock, "订阅 ack 超时")
        }, ackTimeoutMs)
        ackTimer.unref?.()
        subSock.on("data", (chunk) => {
          buffer += chunk.toString("utf8")
          let idx
          while ((idx = buffer.indexOf("\n")) >= 0 && !sub.closed) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (!line) continue
            let msg
            try {
              msg = JSON.parse(line)
            } catch {
              continue
            }
            if (!acked) {
              acked = true
              clearTimeout(ackTimer)
              if (msg.error) {
                const err = msg.error ?? {}
                // events_lost：server 溢出断开订阅——按文档口径重订阅 + 对账。
                this.#lose(sub, subSock, String(err.code ?? "events_lost"))
                return
              }
              try {
                sub.onEvent({ kind: "subscribed", detail: msg.result ?? msg })
              } catch {}
              continue
            }
            if (msg.error) {
              // ack 之后的 error 帧（如 events_lost）：同样断开订阅走 onLost，别当普通事件吞掉
              this.#lose(sub, subSock, String(msg.error.code ?? "events_lost"))
              return
            }
            try {
              sub.onEvent(msg)
            } catch (e) {
              this.log?.(`herdr socket 事件回调异常：${e.message}`)
            }
          }
        })
        subSock.on("error", () => this.#lose(sub, subSock, "订阅连接错误"))
        subSock.on("close", () => {
          if (!sub.closed) this.#lose(sub, subSock, "订阅连接关闭")
        })
        subSock.write(`${JSON.stringify({ id: subId, method: "events.subscribe", params: { subscriptions } })}\n`)
        sub.close = () => {
          sub.closed = true
          this.activeSubs.delete(sub)
          try {
            subSock.destroy()
          } catch {}
        }
      } catch (e) {
        this.activeSubs.delete(sub)
        onLost(e)
      }
    })()
    return sub
  }

  #lose(sub, sock, reason) {
    try {
      sock.destroy()
    } catch {}
    if (!sub.closed) {
      sub.closed = true
      this.activeSubs.delete(sub)
      try {
        sub.onLost(new HerdrCoreError(`herdr 订阅断开：${reason}`, { code: "subscription_lost" }))
      } catch {}
    }
  }

  close() {
    try {
      this.feed?.close?.()
    } catch {}
    for (const sub of this.activeSubs) {
      sub.closed = true
    }
    this.activeSubs.clear()
  }
}
