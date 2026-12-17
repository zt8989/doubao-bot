// 聊天消息投递确认：转录出现消息才算成功，超时回 Inbox 重试。
import test from "node:test"
import assert from "node:assert/strict"
import { confirmChatDelivered, createChatMessageHandler } from "../src/service.mjs"

const EVENTS = [{ text: "创建工单 知识库话术改成如下" }]
const now = Date.now()
const instant = (ms) => (ms) => new Promise((r) => setTimeout(r, 1))

function fixture({ rows = [], carrier = "zcode", okFlag = true, throwErr = null, base = null } = {}) {
  const polls = []
  const stream = {
    transcript: async () => {
      polls.push(1)
      if (throwErr) throw throwErr
      if (!okFlag) return { ok: false, carrier: "dws" }
      return { ok: true, carrier, conv: "router-1", rows, cursor: rows.length }
    },
  }
  const baseCalls = []
  const ctx = {
    log: () => {},
    chat: { messagesBase: async () => { baseCalls.push(1); return base } },
  }
  return { ctx, stream, polls, baseCalls }
}

test("确认成功：新增 user 消息含归一化前缀即通过", async () => {
  const { ctx, stream, polls } = fixture({
    rows: [
      { kind: "message", id: "u1", role: "user" },
      { kind: "part", messageId: "u1", type: "text", text: "【Chat UI 用户消息】\n创建工单 知识库话术改成如下：您好！…" },
    ],
  })
  await confirmChatDelivered(ctx, EVENTS, now, { stream, timeoutMs: 5000, pollMs: 1, sleep: instant })
  assert.equal(polls.length, 1, "第一轮命中即返回")
})

test("确认成功：transcript 直读炸了回落 messagesBase", async () => {
  const { ctx, stream, baseCalls, polls } = fixture({
    throwErr: new Error("db locked"),
    base: { messages: [{ role: "user", text: "【Chat UI 用户消息】创建工单 知识库话术改成如下" }] },
  })
  await confirmChatDelivered(ctx, EVENTS, now, { stream, timeoutMs: 5000, pollMs: 1, sleep: instant })
  assert.ok(baseCalls.length >= 1, "走了账本回落")
  assert.ok(polls.length >= 1)
})

test("确认成功：非 zcode 载体（ok:false）走账本回落", async () => {
  const { ctx, stream, baseCalls } = fixture({
    okFlag: false,
    base: { messages: [{ role: "user", text: "创建工单 知识库话术改成如下" }] },
  })
  await confirmChatDelivered(ctx, EVENTS, now, { stream, timeoutMs: 5000, pollMs: 1, sleep: instant })
  assert.ok(baseCalls.length >= 1)
})

test("确认失败：超时未出现 → 抛错（事件回 Inbox 重试）", async () => {
  const { ctx, stream } = fixture({ rows: [] })
  await assert.rejects(
    () => confirmChatDelivered(ctx, EVENTS, now, { stream, timeoutMs: 30, pollMs: 5, sleep: instant }),
    /投递确认失败/,
  )
})

test("空事件直接通过；消息文本归一化（空白折叠）后比对", async () => {
  const { ctx, stream } = fixture({
    rows: [
      { kind: "message", id: "u1", role: "user" },
      { kind: "part", messageId: "u1", type: "text", text: "【Chat UI 用户消息】创建工单\n知识库话术 改成如下" },
    ],
  })
  await confirmChatDelivered(ctx, [], now, { stream, timeoutMs: 100, pollMs: 1, sleep: instant })
  await confirmChatDelivered(ctx, [{ text: "创建工单\n知识库话术 改成如下" }], now, { stream, timeoutMs: 3000, pollMs: 1, sleep: instant })
})

test("会话在跑：deadline 顺延等 turn 收工，排队消息晚到也算送达（2026-12-09 反复投送事故）", async () => {
  // 前 3 轮转录为空且会话在跑（固定 30ms 窗口早已超时抛错），第 4 轮消息才上转录
  const rounds = [
    [],
    [],
    [],
    [
      { kind: "message", id: "u1", role: "user" },
      { kind: "part", messageId: "u1", type: "text", text: "创建工单 知识库话术改成如下" },
    ],
  ]
  let i = 0
  const stream = { transcript: async () => ({ ok: true, carrier: "zcode", rows: rounds[Math.min(i++, rounds.length - 1)], cursor: 0 }) }
  const ctx = { log: () => {}, chat: { messagesBase: async () => ({ messages: [] }) } }
  await confirmChatDelivered(ctx, EVENTS, now, {
    stream, timeoutMs: 30, pollMs: 1, sleep: instant,
    runningFn: async () => true, maxWaitMs: 600000,
  })
  assert.ok(i >= 3, "在跑期间窗口必须顺延，不能 30ms 就放弃")
})

test("会话收工后不再顺延：超时照常抛错回 Inbox 重试", async () => {
  const { ctx, stream } = fixture({ rows: [] })
  await assert.rejects(
    () => confirmChatDelivered(ctx, EVENTS, now, { stream, timeoutMs: 30, pollMs: 5, sleep: instant, runningFn: async () => false }),
    /投递确认失败/,
  )
})

test("会话一直跑：硬上限 maxWaitMs 到点抛错，不无限等", async () => {
  const { ctx, stream } = fixture({ rows: [] })
  await assert.rejects(
    () => confirmChatDelivered(ctx, EVENTS, now, { stream, timeoutMs: 20, pollMs: 1, sleep: instant, runningFn: async () => true, maxWaitMs: 60 }),
    /投递确认失败/,
  )
})


test("createChatMessageHandler：看门狗后台跑，不阻塞事件完成（不再挂 processing）", async () => {
  const logs = []
  const cleared = []
  let confirmCalls = 0
  const ctx = {
    log: (m) => logs.push(m),
    feishu: { markProcessing: () => {}, clearProcessing: () => cleared.push("feishu") },
    wechat: { markProcessing: () => {}, clearProcessing: () => cleared.push("wechat") },
    chat: { deliver: async () => ({ ok: true, convId: "router-1" }) },
    cfg: {},
  }
  const handler = createChatMessageHandler(ctx, {
    // 永不结束的看门狗：旧实现 await 它，事件就永远挂在 processing
    confirm: () => { confirmCalls += 1; return new Promise(() => {}) },
  })
  const t0 = Date.now()
  const r = await handler([{ id: 1, text: "你好" }])
  assert.equal(r.ok, true)
  assert.ok(Date.now() - t0 < 500, "deliver 成功即返回，不等看门狗")
  await new Promise((res) => setTimeout(res, 10))
  assert.equal(confirmCalls, 1, "看门狗已后台启动")
  assert.deepEqual(cleared, [], "看门狗没结束前保持处理中指示")
})

test("createChatMessageHandler：看门狗超时只告警留痕并熄灭处理中；deliver 失败才回 Inbox 重试", async () => {
  const logs = []
  const cleared = []
  const events = []
  const ctx = {
    log: (m) => logs.push(m),
    consoleStore: { event: (e) => events.push(e) },
    feishu: { markProcessing: () => {}, clearProcessing: () => cleared.push("feishu") },
    wechat: { markProcessing: () => {}, clearProcessing: () => cleared.push("wechat") },
    chat: { deliver: async () => ({ ok: true }) },
    cfg: {},
  }
  const handler = createChatMessageHandler(ctx, {
    confirm: async () => { throw new Error("投递确认失败（30s 内转录里尚未出现）") },
  })
  const r = await handler([{ id: 1, text: "被吞的消息" }])
  assert.equal(r.ok, true, "deliver 成功即算投递成功")
  await new Promise((res) => setTimeout(res, 10))
  assert.ok(logs.some((m) => /\[看门狗\].*未上转录/.test(m)), "超时告警留痕")
  assert.equal(events[0]?.kind, "chat_confirm_timeout")
  assert.deepEqual(cleared.sort(), ["feishu", "wechat"], "看门狗结束熄灭处理中指示")

  // deliver 本身失败（pane 死 / agent_gone）：抛错让 Worker 放回 Inbox 重试
  cleared.length = 0
  const bad = createChatMessageHandler(
    { ...ctx, chat: { deliver: async () => { throw new Error("agent target not found") } } },
    { confirm: async () => {} },
  )
  await assert.rejects(() => bad([{ id: 2, text: "x" }]), /agent target not found/)
  assert.deepEqual(cleared.sort(), ["feishu", "wechat"], "投递失败也要熄灭处理中指示")
})
