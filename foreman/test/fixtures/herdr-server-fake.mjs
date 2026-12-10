// herdr server socket 假服务（进程内）：实现 foreman 载体热路径用到的协议子集，
// 帧协议与真 socket 一致（新行分隔 JSON，响应回显 id）。
// 覆盖方法：ping / agent.list / agent.get / agent.read / agent.prompt（blocked 拒发）/
// events.subscribe（ack + pushEvent 推送 / events_lost 注入）。
// 其余方法回 unknown_method——驱动对未覆盖方法的回落路径由 CLI-fake 用例覆盖。
import net from "node:net"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function startHerdrServerFake({ agents = [] } = {}) {
  const state = {
    agents: agents.map((a) => ({ agent: "zcode", terminal_title_stripped: "", ...a })),
    prompts: [],
    blocked: new Set(),
    calls: {},
    eventConns: [],
  }
  const conns = new Set()
  const server = net.createServer((socket) => {
    conns.add(socket)
    socket.on("close", () => conns.delete(socket))
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        respond(socket, msg)
      }
    })
  })

  function respond(socket, msg) {
    const { id, method, params = {} } = msg
    state.calls[method] = (state.calls[method] ?? 0) + 1
    const write = (obj) => socket.write(`${JSON.stringify(obj)}\n`)
    switch (method) {
      case "ping":
        return write({ id, result: { type: "pong", version: "0.9.5-fake", protocol: 22 } })
      case "agent.list":
        return write({ id, result: { agents: state.agents } })
      case "agent.get": {
        const a = state.agents.find((x) => x.pane_id === params.target)
        if (!a) return write({ id, error: { code: "agent_not_found", message: `agent not found: ${params.target}` } })
        return write({ id, result: { agent: a } })
      }
      case "agent.read": {
        const a = state.agents.find((x) => x.pane_id === params.target)
        const text = a?.screen ?? ""
        return write({ id, result: { type: "pane_read", read: { pane_id: params.target, text } } })
      }
      case "agent.prompt": {
        const a = state.agents.find((x) => x.pane_id === params.target)
        if (!a) return write({ id, error: { code: "agent_not_found", message: `agent not found: ${params.target}` } })
        // 与真实 herdr 一致：agent 处于 blocked（状态位或显式登记）时拒发输入
        if (a.agent_status === "blocked" || state.blocked.has(params.target)) {
          return write({ id, error: { code: "agent_blocked", message: "agent is blocked; input not sent" } })
        }
        state.prompts.push({ target: params.target, text: params.text, at: Date.now() })
        a.agent_status = "working"
        return write({ id, result: { queued: true } })
      }
      case "events.subscribe": {
        write({ id, result: { subscribed: true } })
        state.eventConns.push(socket)
        return
      }
      case "fake.hang":
        return // 故意不响应：超时用例
      default:
        return write({ id, error: { code: "unknown_method", message: `unknown method "${method}"` } })
    }
  }

  return {
    state,
    prompts: () => state.prompts,
    calls: () => state.calls,
    setAgents(list) {
      state.agents = list
    },
    setBlocked(paneId, on = true) {
      if (on) state.blocked.add(paneId)
      else state.blocked.delete(paneId)
    },
    pushEvent(evt) {
      for (const sock of state.eventConns) sock.write(`${JSON.stringify(evt)}\n`)
    },
    lostEvents() {
      // 模拟 server 溢出：给所有订阅连接回 error 并断开
      for (const sock of state.eventConns) {
        sock.write(`${JSON.stringify({ error: { code: "events_lost", message: "overflow" } })}\n`)
        sock.destroy()
      }
      state.eventConns.length = 0
    },
    listen() {
      return new Promise((resolve, reject) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-herdrfake-"))
        const sockPath = path.join(dir, "herdr.sock")
        const cleanup = () => {
          try {
            fs.rmSync(dir, { recursive: true, force: true })
          } catch {}
        }
        server.once("error", reject)
        // 真 unix socket 文件：与生产 herdr.sock 同语义（客户端按路径连接）
        server.listen(sockPath, () => resolve({ path: sockPath, close: () => server.close(cleanup) }))
      })
    },
    close: () =>
      new Promise((resolve) => {
        for (const sock of conns) sock.destroy()
        server.close(() => resolve())
      }),
  }
}
