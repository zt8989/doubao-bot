// 微信通道：入站分类（白名单/类型）、Gateway 入箱（持久层去重口径）、出站直发、
// 处理中状态、wechat 配置归一，以及 noticeOf 的微信配方（收发全链路的可测部分）。
// 不触网：SDK 在 start() 里才 import，这里只用 fake bot 对象喂 Gateway。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { classifyInboundWeChat, WeChatGateway } from "../src/wechat.mjs"
import { loadConfig, normalizeWeChatSection } from "../src/config.mjs"
import { noticeOf } from "../src/workflow/chat.mjs"
import { outboundPayload } from "../src/outbound.mjs"
import { startServer } from "../src/service.mjs"

const wechatCfg = (over = {}) => ({
  enabled: true,
  allowUsers: ["wxid_boss"],
  dataDir: "",
  ...over,
})

// SDK IncomingMessage 的最小形状
const msg = (over = {}) => ({
  messageId: "7400000000001",
  userId: "wxid_boss",
  text: "帮我看看这个工单",
  type: "text",
  images: [],
  raw: { id: "7400000000001" },
  ...over,
})

test("classifyInboundWeChat：白名单放行/拒收；留空放行所有人", () => {
  const cfg = wechatCfg()
  const ok = classifyInboundWeChat(cfg, msg())
  assert.deepEqual(ok, {
    accept: true,
    chatType: "p2p",
    chatId: "wxid_boss",
    senderId: "wxid_boss",
    messageId: "7400000000001",
    text: "帮我看看这个工单",
  })
  const stranger = classifyInboundWeChat(cfg, msg({ userId: "wxid_other" }))
  assert.equal(stranger.accept, false)
  assert.match(stranger.reason, /白名单/)
  // 白名单留空 = 放行所有私聊
  const open = classifyInboundWeChat(wechatCfg({ allowUsers: [] }), msg({ userId: "wxid_anyone" }))
  assert.equal(open.accept, true)
})

test("classifyInboundWeChat：缺 id/缺目标/空正文/非文本类型拒收", () => {
  const cfg = wechatCfg({ allowUsers: [] })
  assert.equal(classifyInboundWeChat(cfg, msg({ messageId: "" })).accept, false)
  assert.equal(classifyInboundWeChat(cfg, msg({ userId: "" })).accept, false)
  const noText = classifyInboundWeChat(cfg, msg({ text: "   " }))
  assert.equal(noText.accept, false)
  assert.match(noText.reason, /没有正文/)
  const file = classifyInboundWeChat(cfg, msg({ type: "file", text: "" }))
  assert.equal(file.accept, false)
  assert.match(file.reason, /文本或图片/)
  // 图片：带内容放行、没内容拒收
  assert.equal(classifyInboundWeChat(cfg, msg({ type: "image", text: "", images: [{ mimeType: "image/png" }] })).accept, true)
  assert.equal(classifyInboundWeChat(cfg, msg({ type: "image", text: "" })).accept, false)
})

test("classifyInboundWeChat：引用消息把 quotedMessage 拼进正文（【引用】前缀）", () => {
  const cfg = wechatCfg()
  // SDK 消息缓存命中：quotedMessage.text 已回填
  const withQuote = classifyInboundWeChat(cfg, msg({
    text: "这块应该已经实现了一部分",
    quotedMessage: { messageId: "7400000000000", text: "jwt的免登使用 type和key 分别为 app", fromBot: false },
  }))
  assert.equal(withQuote.accept, true)
  assert.equal(withQuote.text, "【引用 对方】jwt的免登使用 type和key 分别为 app\n这块应该已经实现了一部分")
  // 引用 bot 自己的消息：from 标 bot
  const quoteBot = classifyInboundWeChat(cfg, msg({
    text: "不对，再查一下",
    quotedMessage: { messageId: "7400000000009", text: "口径已修正", fromBot: true },
  }))
  assert.equal(quoteBot.text, "【引用 bot】口径已修正\n不对，再查一下")
  // 新客户端只给 id 且缓存未命中（重启后）：text/title 都空 → 只转发正文，不造假引用
  const idOnly = classifyInboundWeChat(cfg, msg({
    text: "这条是回复",
    quotedMessage: { messageId: "7400000000099" },
  }))
  assert.equal(idOnly.text, "这条是回复")
  // 旧客户端 title 摘要回落
  const titleOnly = classifyInboundWeChat(cfg, msg({
    text: "看这个",
    quotedMessage: { title: "[图片]" },
  }))
  assert.equal(titleOnly.text, "【引用 对方】[图片]\n看这个")
})

function tmpCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-wechat-"))
  const stateFile = path.join(dir, "state.json")
  return { dir, stateFile }
}

test("WeChatGateway.onMessage：命中入箱（payload/dedupeKey 口径同 feishu）", async () => {
  const { stateFile } = tmpCtx()
  const enqueued = []
  const logs = []
  const gateway = new WeChatGateway({
    cfg: { stateFile, wechat: wechatCfg() },
    ctx: { inbox: { enqueue: (e) => enqueued.push(e) } },
    log: (m) => logs.push(m),
  })
  await gateway.onMessage(msg())
  assert.equal(enqueued.length, 1)
  const event = enqueued[0]
  assert.equal(event.kind, "chat.message")
  assert.equal(event.text, "帮我看看这个工单")
  assert.equal(event.payload.source, "wechat")
  assert.equal(event.payload.chatType, "p2p")
  assert.equal(event.payload.chatId, "wxid_boss")
  assert.equal(event.payload.senderId, "wxid_boss")
  assert.equal(event.payload.clientId, "wechat-7400000000001")
  assert.equal(event.dedupeKey, `chat:message:${event.payload.clientId}`)
  assert.equal(event.dedupeMode, "forever")

  // 白名单外拒收：不入箱，计入 rejected 并落日志
  await gateway.onMessage(msg({ userId: "wxid_no", messageId: "7400000000002" }))
  assert.equal(enqueued.length, 1)
  assert.equal(gateway.status.rejected, 1)
  assert.equal(gateway.status.accepted, 1)
  assert.ok(logs.some((m) => m.includes("白名单")))
  assert.ok(gateway.status.lastInboundAt)

  // SDK 重投（游标未提交）：Inbox 返回 duplicate/dropped → 计 duplicates 不重复入箱
  gateway.ctx.inbox.enqueue = () => ({ id: 9, status: "dropped", reason: "duplicate", duplicateOf: 1 })
  await gateway.onMessage(msg({ messageId: "7400000000003" }))
  assert.equal(enqueued.length, 1)
  assert.equal(gateway.status.duplicates, 1)
})

test("WeChatGateway.onMessage：图片落盘并入箱（payload.imagePath），失败不入箱", async (t) => {
  const { dir, stateFile } = tmpCtx()
  const enqueued = []
  const logs = []
  const gateway = new WeChatGateway({
    cfg: { stateFile, wechat: wechatCfg({ allowUsers: [] }) },
    ctx: { inbox: { enqueue: (e) => enqueued.push(e) } },
    log: (m) => logs.push(m),
  })
  gateway.bot = {
    download: async () => ({ buffer: Buffer.from("fake-png-bytes") }),
    send: async () => ({}),
  }
  const imageMsg = msg({ messageId: "7400000000009", type: "image", text: "", images: [{ mimeType: "image/png" }] })
  await gateway.onMessage(imageMsg)
  assert.equal(enqueued.length, 1)
  const saved = path.join(dir, "wechat-images", "7400000000009.png")
  assert.equal(fs.existsSync(saved), true)
  const event = enqueued[0]
  assert.equal(event.payload.imagePath, saved)
  assert.equal(event.payload.messageType, "image")
  assert.ok(event.text.includes(saved))

  // 下载失败：重试后放弃，不入箱、落日志
  gateway.bot.download = async () => {
    throw new Error("CDN 抖了")
  }
  await gateway.onMessage(msg({ messageId: "7400000000010", type: "image", text: "", images: [{ mimeType: "image/png" }] }))
  assert.equal(enqueued.length, 1)
  assert.ok(logs.some((m) => m.includes("微信图片下载失败")))
})

test("WeChatGateway：worker 认领点亮处理中，回复送出/投递失败熄灭，view 透出", () => {  const { stateFile } = tmpCtx()
  const gateway = new WeChatGateway({
    cfg: { stateFile, wechat: wechatCfg() },
    ctx: { inbox: { enqueue: () => {} } },
    log: () => {},
  })
  assert.equal(gateway.status.processing, null)

  // worker 认领到一批 chat.message（含飞书/控制台来源的）：只按微信来源点亮，取最后一条
  gateway.markProcessing([
    { text: "控制台问的", payload: { source: "chat-ui", clientId: "c1" } },
    { text: "微信问的比较急", payload: { source: "wechat", chatType: "p2p", chatId: "wxid_boss", senderId: "wxid_boss", clientId: "wechat-1" } },
  ])
  assert.equal(gateway.status.processing.chatId, "wxid_boss")
  assert.equal(gateway.status.processing.text, "微信问的比较急")
  assert.equal(gateway.view().processing.chatId, "wxid_boss")

  // bot 回复经 outbox 送出 → Dispatcher 调 clearProcessing 熄灭
  gateway.clearProcessing()
  assert.equal(gateway.status.processing, null)

  // 非微信批次不点亮
  gateway.markProcessing([{ text: "x", payload: { source: "feishu", chatId: "oc_1" } }])
  assert.equal(gateway.status.processing, null)
})

test("WeChatGateway：处理中持续发「正在输入」，熄灭时 stopTyping 收尾（best-effort）", async (t) => {
  const { stateFile } = tmpCtx()
  const typings = []
  const stops = []
  const gateway = new WeChatGateway({
    cfg: { stateFile, wechat: wechatCfg() },
    ctx: { inbox: { enqueue: () => {} } },
    log: () => {},
    typingIntervalMs: 15,
  })
  gateway.bot = {
    sendTyping: async (userId) => { typings.push(userId) },
    stopTyping: async (userId) => { stops.push(userId) },
  }
  t.after(() => gateway.stop())

  // worker 认领微信消息：立即发一次 typing，并按间隔续发
  gateway.markProcessing([{ text: "微信问的", payload: { source: "wechat", chatType: "p2p", chatId: "wxid_boss", senderId: "wxid_boss" } }])
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(typings.includes("wxid_boss"), "认领后要有 typing")
  assert.ok(typings.length >= 2, `处理窗口内要续发（实际 ${typings.length} 次）`)

  // 回复送出 → clearProcessing：停续发 + stopTyping 收尾
  gateway.clearProcessing()
  const afterClear = typings.length
  assert.deepEqual(stops, ["wxid_boss"])
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(typings.length, afterClear, "熄灭后不再续发")

  // typing 失败不拦处理：抛错也吞掉
  gateway.bot.sendTyping = async () => { throw new Error("无票据") }
  gateway.markProcessing([{ text: "再来一条", payload: { source: "wechat", chatType: "p2p", chatId: "wxid_b" } }])
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(gateway.status.processing.chatId, "wxid_b", "typing 失败不影响处理中状态")

  // 没 bot（通道未起）：markProcessing 不炸
  const off = new WeChatGateway({ cfg: { stateFile, wechat: wechatCfg() }, ctx: {}, log: () => {}, typingIntervalMs: 15 })
  off.markProcessing([{ text: "x", payload: { source: "wechat", chatId: "wxid_c" } }])
  assert.equal(off.status.processing.chatId, "wxid_c")
  off.stop()
})

test("WeChatGateway.sendOutbound：bot.send 直发，chatId/userId 二选一，错误透出", async () => {
  const calls = []
  const gw = new WeChatGateway({ cfg: { stateFile: "/tmp/x.json", wechat: wechatCfg({ allowUsers: [] }) }, ctx: {}, log: () => {} })
  gw.bot = {
    send: async (userId, content) => {
      calls.push({ userId, content })
      return { messageId: "8100000000001" }
    },
  }
  const r = await gw.sendOutbound({ chatId: "wxid_boss", markdown: "**好了**" })
  assert.equal(r.messageId, "8100000000001")
  assert.deepEqual(calls[0], { userId: "wxid_boss", content: { text: "**好了**" } })

  await gw.sendOutbound({ userId: "wxid_b", text: "hello" })
  assert.deepEqual(calls[1], { userId: "wxid_b", content: { text: "hello" } })

  // 缺目标：明确报错
  await assert.rejects(() => gw.sendOutbound({ text: "y" }), /chatId 或 userId/)
  // 通道没起：明确报错
  const off = new WeChatGateway({ cfg: { stateFile: "/tmp/x.json", wechat: wechatCfg() }, ctx: {}, log: () => {} })
  await assert.rejects(() => off.sendOutbound({ chatId: "wxid_x", text: "y" }), /未启动/)
  // SDK 拒收（超 24h 主动窗等）：错误带语义透出
  gw.bot.send = async () => {
    throw new Error("send rejected: ret=-2")
  }
  await assert.rejects(() => gw.sendOutbound({ chatId: "wxid_x", text: "y" }), /微信外发失败.*ret=-2/s)
})

test("WeChatGateway.start：不可写的 dataDir 明确报错（不触网）", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-wx-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const gw = new WeChatGateway({
    cfg: { stateFile: path.join(dir, "state.json"), wechat: wechatCfg() },
    ctx: {},
    log: () => {},
  })
  gw.dataDir = "/proc/foreman-not-writable/wechat"
  await assert.rejects(() => gw.start())
})

test("wechat 配置归一：默认关闭；无凭据可配（绑定靠扫码）；名单去空", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-wechat-cfg-"))
  const write = (obj) => {
    const file = path.join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`)
    fs.writeFileSync(file, JSON.stringify(obj))
    return loadConfig(file)
  }
  // 默认关闭：不填任何东西也能过
  const off = write({})
  assert.equal(off.wechat.enabled, false)
  assert.deepEqual(off.wechat.allowUsers, [])
  assert.equal(off.wechat.dataDir, "")
  // 开了不需要凭据（与飞书不同：绑定靠扫码）
  const on = write({ wechat: { enabled: true, allowUsers: ["wxid_a", "", "   "] } }).wechat
  assert.equal(on.enabled, true)
  assert.deepEqual(on.allowUsers, ["wxid_a"])
  // 非对象兜底
  assert.deepEqual(normalizeWeChatSection(null).allowUsers, [])
  assert.equal(normalizeWeChatSection("x").enabled, false)
})

function startServerCfg(obj = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-wechat-srv-"))
  const file = path.join(dir, "foreman.json")
  fs.writeFileSync(file, JSON.stringify({
    stateFile: path.join(dir, "state.json"),
    agent: "noop",
    wechat: { enabled: false },
    service: {
      http: { port: 0, portFile: path.join(dir, "service.port"), db: path.join(dir, "console.db") },
      pidFile: path.join(dir, "foreman.pid"),
      logFile: path.join(dir, "service.log"),
      handshakeTimeoutMs: 500,
      stopTimeoutMs: 500,
    },
    ...obj,
  }))
  return { cfg: loadConfig(file), dir, file }
}

test("applyWeChat：保存写回 config.json + 通道热启停；/api/wechat GET/POST", async () => {
  delete process.env.FOREMAN_SERVE
  const { cfg, dir } = startServerCfg()
  const server = await startServer({ cfg, book: null, driver: { runningMap: async () => ({}) }, log: () => {} })
  try {
    const { applyWeChat } = server.ctx
    assert.equal(server.ctx.wechat, null, "默认关闭不拉起网关")

    // 保存开启：dataDir 故意指到不可写路径，让 start() 在 mkdir 就明确失败（不真连 iLink、
    // 也不挂起等扫码）。归一/写盘照常生效，启动失败只落 wechatError 不挡 apply。
    const view = await applyWeChat({ enabled: true, allowUsers: ["wxid_a"], dataDir: "/proc/foreman-not-writable/wechat" })
    assert.equal(view.ok, true)
    assert.equal(view.config.enabled, true)
    assert.deepEqual(view.config.allowUsers, ["wxid_a"])
    assert.notEqual(view.error, "", "启动失败要透出")
    const onDisk = JSON.parse(fs.readFileSync(cfg.configFile, "utf8"))
    assert.equal(onDisk.wechat.enabled, true)
    assert.equal(onDisk.wechat.allowUsers[0], "wxid_a")

    // merge 语义：只 patch allowUsers，enabled 不动
    const view2 = await applyWeChat({ allowUsers: ["wxid_b"] })
    assert.equal(view2.config.enabled, true)
    assert.deepEqual(view2.config.allowUsers, ["wxid_b"])

    // 关闭：网关停掉，config.json 同步
    const view3 = await applyWeChat({ enabled: false })
    assert.equal(view3.gateway, null)
    assert.equal(JSON.parse(fs.readFileSync(cfg.configFile, "utf8")).wechat.enabled, false)

    // HTTP 面板：GET / POST
    const get1 = await (await fetch(`http://127.0.0.1:${server.port}/api/wechat`)).json()
    assert.equal(get1.ok, true)
    assert.equal(get1.config.enabled, false)
    const post = await fetch(`http://127.0.0.1:${server.port}/api/wechat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch: { enabled: true, allowUsers: ["wxid_c"], dataDir: "/proc/foreman-not-writable/wechat" } }),
    })
    const saved = await post.json()
    assert.equal(saved.ok, true)
    assert.equal(saved.config.allowUsers[0], "wxid_c")

    // 二维码端点：没有待扫的码 → 404
    const qr = await fetch(`http://127.0.0.1:${server.port}/api/wechat/qr.svg`)
    assert.equal(qr.status, 404)
  } finally {
    await server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("noticeOf：微信来源附配方；outboundPayload 校验 wechat 渠道", () => {
  const wechat = noticeOf({ text: "微信问的", payload: { source: "wechat", chatType: "p2p", chatId: "wxid_boss", senderId: "wxid_boss" } })
  assert.match(wechat, /来自微信私聊/)
  assert.match(wechat, /foreman send --type wechat --chat-id wxid_boss --markdown/)
  assert.doesNotMatch(wechat, /24h/, "指导性文字已精简")
  // 图片：带 Read 提示
  const image = noticeOf({
    text: "[图片] 图片已保存到：/tmp/wechat-images/1.png",
    payload: { source: "wechat", chatType: "p2p", chatId: "wxid_boss", messageType: "image", imagePath: "/tmp/wechat-images/1.png" },
  })
  assert.match(image, /先 Read 看图再答/)
  // 控制台来源不带尾巴
  assert.equal(noticeOf({ text: "控制台问的", payload: { source: "chat-ui" } }), "【Chat UI 用户消息】\n控制台问的")

  // outbound：wechat 渠道同 feishu 校验口径
  const payload = outboundPayload("wechat", { chatId: "wxid_boss", markdown: "**hi**" })
  assert.deepEqual(payload, { channel: "wechat", payload: { chatId: "wxid_boss", userId: "", markdown: "**hi**" } })
  assert.throws(() => outboundPayload("wechat", { chatId: "a", userId: "b", text: "x" }), /必须且只能提供一个/)
  assert.throws(() => outboundPayload("wechat", { chatId: "a", text: "x", markdown: "y" }), /--text 与 --markdown/)
  assert.throws(() => outboundPayload("nonsense", {}), /mail\|lark\|feishu\|wechat/)
})
