// HerdrCoreClient 单测：对假 herdr server（unix socket）验证帧收发、id 关联、
// blocked 拒发、超时熔断、缺失 socket 降级、事件订阅 ack/推送/断开回调。
import test from "node:test"
import assert from "node:assert/strict"
import { startHerdrServerFake } from "./fixtures/herdr-server-fake.mjs"
import { HerdrCoreClient, HerdrCoreError, resolveSocketPath } from "../src/herdrcore.mjs"

async function withServer(t, { agents } = {}) {
  const fake = startHerdrServerFake({ agents })
  const { path } = await fake.listen()
  const client = new HerdrCoreClient({ socketPath: path })
  t.after(async () => {
    client.close()
    await fake.close()
  })
  return { fake, client, path }
}

test("ping/agentList/agentGet/agentRead：帧收发与字段提取", async (t) => {
  const { fake, client } = await withServer(t, {
    agents: [
      { agent_status: "working", pane_id: "wA:p1", state_change_seq: 5, screen: " ◈ magpie ─ ◉ yolo" },
      { agent_status: "idle", pane_id: "wA:p2", state_change_seq: 9, screen: "~/repo (sit-20261217)" },
    ],
  })
  const pong = await client.ping()
  assert.equal(pong.type, "pong")
  assert.equal(pong.protocol, 22)
  const agents = await client.agentList()
  assert.equal(agents.length, 2)
  const a = await client.agentGet("wA:p1")
  assert.equal(a.agent_status, "working")
  assert.equal(a.state_change_seq, 5)
  // read 提取 read.text（真实响应形状 {"type":"pane_read","read":{text}}）
  const text = await client.agentRead("wA:p2", { lines: 5 })
  assert.equal(text, "~/repo (sit-20261217)")
  // fake 记录了方法调用：读屏走的是 agent.read
  assert.ok(fake.calls()["agent.read"] >= 1)
})

test("agentPrompt：空闲 agent 提交成功并翻成 working；blocked 拒发；未知目标 agent_not_found", async (t) => {
  const { fake, client } = await withServer(t, {
    agents: [
      { agent_status: "idle", pane_id: "wB:p1", state_change_seq: 1 },
      { agent_status: "blocked", pane_id: "wB:p2", state_change_seq: 2 },
    ],
  })
  await client.agentPrompt("wB:p1", "把这件事做完")
  assert.equal(fake.prompts().length, 1)
  assert.equal(fake.prompts()[0].text, "把这件事做完")
  assert.equal(fake.state.agents[0].agent_status, "working", "提交后翻 working")
  await assert.rejects(() => client.agentPrompt("wB:p2", "x"), (e) => e.code === "agent_blocked")
  assert.equal(fake.prompts().length, 1, "blocked 的输入不落账")
  await assert.rejects(() => client.agentPrompt("wB:none", "x"), (e) => e.code === "agent_not_found", "未知目标透传 server 的 agent_not_found")
})

test("超时与熔断：hang 方法触发超时，窗口内的后续调用快速失败", async (t) => {
  const { client } = await withServer(t, { agents: [] })
  await assert.rejects(() => client.call("fake.hang", {}, { timeoutMs: 300 }), /超时/)
  const t0 = Date.now()
  await assert.rejects(() => client.call("fake.hang", {}, { timeoutMs: 300 }), /熔断/)
  assert.ok(Date.now() - t0 < 200, "熔断窗口内应立即失败不重连")
})

test("socket 不存在：herdr_core_unavailable（调用方据此回落 CLI）", async (t) => {
  const client = new HerdrCoreClient({ socketPath: "/tmp/不存在的-herdr.sock" })
  await assert.rejects(() => client.ping(), (e) => e.code === "herdr_core_unavailable")
})

test("resolveSocketPath：显式 > HERDR_SOCKET_PATH > HERDR_SESSION > 默认", (t) => {
  const prevPath = process.env.HERDR_SOCKET_PATH
  const prevSession = process.env.HERDR_SESSION
  t.after(() => {
    if (prevPath === undefined) delete process.env.HERDR_SOCKET_PATH
    else process.env.HERDR_SOCKET_PATH = prevPath
    if (prevSession === undefined) delete process.env.HERDR_SESSION
    else process.env.HERDR_SESSION = prevSession
  })
  process.env.HERDR_SOCKET_PATH = ""
  process.env.HERDR_SESSION = ""
  assert.equal(resolveSocketPath("/a/sock"), "/a/sock")
  process.env.HERDR_SOCKET_PATH = "/env/sock"
  assert.equal(resolveSocketPath(""), "/env/sock")
  // HERDR_SOCKET_PATH 优先于 HERDR_SESSION：不清前者，session 不生效
  process.env.HERDR_SOCKET_PATH = ""
  process.env.HERDR_SESSION = "work"
  assert.match(resolveSocketPath(""), /sessions[\\/]work[\\/]herdr\.sock$/)
  process.env.HERDR_SESSION = ""
  assert.match(resolveSocketPath(""), /[\\/]herdr\.sock$/)
})

test("事件订阅：ack 后收推送；events_lost → onLost 回调", async (t) => {
  const { fake, path } = await withServer(t, { agents: [] })
  const events = []
  const lost = []
  const client = new HerdrCoreClient({ socketPath: path })
  const sub = client.subscribe([{ type: "pane.agent_status_changed" }], {
    onEvent: (e) => events.push(e),
    onLost: (e) => lost.push(e),
  })
  // ack 帧（kind=subscribed）
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(events.some((e) => e.kind === "subscribed"), "应收到订阅确认")
  // 推送一帧事件
  fake.pushEvent({ type: "pane.agent_status_changed", pane_id: "wA:p1", agent_status: "idle" })
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(events.some((e) => e.type === "pane.agent_status_changed"))
  // 溢出断开 → onLost
  fake.lostEvents()
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(lost.length, 1)
  assert.equal(lost[0].code, "subscription_lost")
  sub.close?.()
})

test("订阅连接断开：server 关闭连接 → onLost 回调", async (t) => {
  const { fake, client } = await withServer(t, { agents: [] })
  const lost = []
  const sub = client.subscribe([{ type: "pane.closed" }], { onEvent: () => {}, onLost: (e) => lost.push(e) })
  await new Promise((r) => setTimeout(r, 150))
  await fake.close() // server 整个关掉 → 订阅连接 close
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(lost.length, 1)
  client.close()
})

test("ensureEventFeed：断线自动重订阅，重连成功回调 onRecover，事件恢复推送", async (t) => {
  const { fake, path, listen } = await (async () => {
    const fake = startHerdrServerFake({ agents: [] })
    const { path } = await fake.listen()
    return { fake, path }
  })()
  const client = new HerdrCoreClient({ socketPath: path })
  const events = []
  let recovers = 0
  const feed = client.ensureEventFeed({
    subscriptions: [{ type: "pane.agent_status_changed" }],
    onEvent: (e) => events.push(e),
    onRecover: () => {
      recovers++
    },
  })
  await new Promise((r) => setTimeout(r, 150))
  // 首连也走 onRecover（对账口径：feed 认为每次连接建立都该对账一次）
  assert.ok(recovers >= 1, "首连回调 onRecover")
  // server 溢出断开订阅连接 → feed 自动重连
  fake.lostEvents()
  await new Promise((r) => setTimeout(r, 900))
  assert.ok(recovers >= 2, "断开后自动重订阅")
  fake.pushEvent({ type: "pane.agent_status_changed", pane_id: "wZ:p1", agent_status: "idle" })
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(events.some((e) => e.type === "pane.agent_status_changed"), "重连后事件恢复推送")
  feed.close()
  client.close()
  void listen
})

// feed 帧归一（2026-12-17 探针实测）：包裹帧拆包 + 下划线拼写归一；顶层状态帧原样透传。
test("normalizeFeedEvent：包裹帧 {event,data} 拆包并归一 pane_closed", async () => {
  const { normalizeFeedEvent } = await import("../src/herdrcore.mjs")
  const wrapped = normalizeFeedEvent({ event: "pane_closed", data: { pane_id: "w22Y:p2", type: "pane_closed", workspace_id: "w22Y" } })
  assert.deepEqual(wrapped, { type: "pane.closed", paneId: "w22Y:p2", status: "", seq: 0 })

  const status = normalizeFeedEvent({ type: "pane.agent_status_changed", pane_id: "w236:p1", agent_status: "working", state_change_seq: 42 })
  assert.deepEqual(status, { type: "pane.agent.status.changed", paneId: "w236:p1", status: "working", seq: 42 })

  const junk = normalizeFeedEvent({ hello: "world" })
  assert.equal(junk.paneId, "")
  assert.equal(normalizeFeedEvent(null).paneId, "")
})
