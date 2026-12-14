// 微信入站通道（个人微信 · ClawBot 官方协议）：经 @wechatbot/wechatbot SDK 直连腾讯
// ilinkai 长轮询端点——绑定走官方 ClawBot 插件同款扫码（微信「设置→插件」），不是协议 hook。
// 收消息 → Inbox chat.message，复用现有链路（Worker → chat.deliver → routerOnce → router agent），
// 本文件不碰会话编排。回复发到哪由 router agent 看投递包装里的来源说明自己决定，调
// foreman send 入 Outbox（wechat 渠道经 bot.send 直发）；iLink 只允许在「最近 24h 内有来
// 消息」的会话主动发，超窗会被拒（ret=-2），错误原样进 Outbox 重试/落 last_error。
//
// 去重不靠内存 LRU：SDK 的长轮询游标在 handler 成功后才提交，处理失败/服务重启会重投
// 同一批——入箱 dedupeKey（chat:message:wechat-<messageId>，forever 模式）是持久层去重，
// 命中即丢弃并计入 duplicates。机器人自己外发的消息不会从 getupdates 回来（iLink 语义，
// 与飞书 WS 的回声不同），无回声拦截。
//
// service 里 enabled 才动态 import 本文件；SDK 也在 start() 里才 import——测试 import
// 本模块做纯函数校验时不加载 SDK。凭据与游标落 wechat.dataDir（默认 <stateFile 同目录>/wechat），
// 重启 login() 自动恢复会话免扫码；首次绑定要人扫码（二维码同步进 service.log 与 view()）。
import fs from "node:fs"
import path from "node:path"
import { nowIso } from "./util.mjs"

// 落盘扩展名按 SDK 报的 mime 映射；认不出的一律按 png 存。
const IMAGE_EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
}

// 入站分类（纯函数，供 Gateway 与测试共用）：微信只有私聊（iLink 不支持群），规则 =
// 必须带 userId + messageId（去重与回复都靠它）、只收文本/图片、私聊白名单（留空放行）。
// msg 是归一后的 SDK IncomingMessage 字段子集：{ messageId, userId, text, type, imageCount, quotedMessage }。
// 带引用的消息把被引内容拼进正文（「【引用】…」前缀），router 才能看见指代对象——
// SDK 的 msg.text 只含新消息正文，quotedMessage 是独立字段。

// 引用块正文：text 优先（新客户端只给 id 时由 SDK 消息缓存回填），回落 title（旧客户端的摘要行）。
function quotedLine(q = {}) {
  const body = String(q.text ?? q.title ?? "").trim()
  if (!body) return ""
  const from = q.fromBot ? "bot" : "对方"
  return `【引用 ${from}】${body}`
}

export function classifyInboundWeChat(cfg, msg = {}) {
  const userId = String(msg.userId ?? "").trim()
  const messageId = String(msg.messageId ?? "").trim()
  const type = String(msg.type ?? "text")
  const imageCount = Number(msg.imageCount ?? (Array.isArray(msg.images) ? msg.images.length : 0))
  const deny = (reason) => ({ accept: false, reason, messageId, userId })

  if (!messageId) return deny("缺 messageId（去重与幂等要用）")
  if (!userId) return deny("缺 userId（没有回复目标）")
  // allowUsers 留空 = 放行所有私聊（单管理员自用默认）；配了就只放名单内。
  if (cfg.allowUsers.length && !cfg.allowUsers.includes(userId)) {
    return deny("私聊发送者不在 wechat.allowUsers 白名单")
  }
  const quote = quotedLine(msg.quotedMessage)
  const body = String(msg.text ?? "").trim()
  const text = quote ? `${quote}\n${body}` : body
  if (type === "text") {
    if (!text) return deny("文本消息没有正文")
  } else if (type === "image") {
    if (!imageCount) return deny("图片消息没有图片内容")
  } else {
    return deny(`暂只收文本或图片消息（收到 ${type || "未知类型"}）`)
  }
  return {
    accept: true,
    chatType: "p2p",
    chatId: userId,
    senderId: userId,
    messageId,
    ...(type === "image" ? { image: true, text: "[图片]" } : { text }),
  }
}

export class WeChatGateway {
  #starting = null // bot.run()（login+start）的后台句柄：首次绑定停在等扫码也不挡调用方
  #ac = null // 本实例的取消信号：gateway 热重启时 abort 旧 bot 的长轮询/登录链
  #lastExpiredLogAt = 0 // -14 日志限流
  #asciiQrLogged = false // 同一次绑定流程只在首张码打终端字符画（刷新码只记 URL）
  #typingTimer = null // 「正在输入」续发定时器（worker 认领点亮、回复送出/投递失败熄灭）
  #typingChatId = ""

  constructor({ cfg, ctx, log = () => {}, typingIntervalMs = 8000 } = {}) {
    this.typingIntervalMs = Number(typingIntervalMs) > 0 ? Number(typingIntervalMs) : 8000
    this.cfg = cfg
    this.ctx = ctx
    this.log = log
    this.wechatCfg = cfg.wechat ?? {}
    // SDK 凭据/游标/上下文令牌都落这个目录（重启免扫码的前提）。
    this.dataDir = String(this.wechatCfg.dataDir ?? "").trim()
      || path.join(path.dirname(path.resolve(cfg.stateFile)), "wechat")
    this.bot = null
    this.status = {
      running: false,
      loginState: "init", // init → need-scan → scanned → ok（expired/error 见 error/loginState）
      error: "",
      qrUrl: "",
      lastInboundAt: "",
      accepted: 0,
      rejected: 0,
      duplicates: 0,
      processing: null,
    }
  }

  // bot 处理状态：worker 认领到微信消息即点亮（控制台 IM 页可见「处理中：…」），
  // bot 的回复经 Outbox 送出后由 Dispatcher 熄灭；投递失败也熄灭（重试认领会重新点亮）。
  markProcessing(events = []) {
    const list = (Array.isArray(events) ? events : [events]).filter((e) => e?.payload?.source === "wechat" && e?.payload?.chatId)
    if (!list.length) return
    const last = list[list.length - 1]
    this.status.processing = {
      chatId: String(last.payload.chatId),
      chatType: String(last.payload.chatType || ""),
      senderId: String(last.payload.senderId || ""),
      text: String(last.text || "").slice(0, 60),
      since: nowIso(),
    }
    // 开工表态（openclaw/herms 式的微信对应物）：对发送者持续发「正在输入」，
    // 微信的输入指示几秒就自动消失，靠定时续发罩住整个 router 处理窗口。
    this.#startTypingLoop(this.status.processing.chatId)
  }

  clearProcessing() {
    this.status.processing = null
    this.#stopTypingLoop()
  }

  // 正在输入循环：立即发一次 + 每 typingIntervalMs 续发；熄灭时 stopTyping 收尾。
  // 全程 best-effort：SDK 没起/无上下文票据/网络抖动都吞掉，绝不影响消息处理。
  #startTypingLoop(chatId) {
    this.#stopTypingLoop()
    if (!chatId || !this.bot || typeof this.bot.sendTyping !== "function") return
    const beat = async () => {
      try {
        await this.bot.sendTyping(chatId)
      } catch {}
    }
    beat()
    this.#typingTimer = setInterval(beat, this.typingIntervalMs)
    this.#typingChatId = chatId
  }

  #stopTypingLoop() {
    if (this.#typingTimer) {
      clearInterval(this.#typingTimer)
      this.#typingTimer = null
    }
    const chatId = this.#typingChatId
    this.#typingChatId = ""
    if (chatId && this.bot && typeof this.bot.stopTyping === "function") {
      this.bot.stopTyping(chatId).catch(() => {})
    }
  }

  async start() {
    // 首次绑定要人扫码：SDK 不代渲染，这里把二维码 URL 存进 status（/api/wechat/qr.svg
    // 出 SVG 给控制台）并往 service.log 打一份终端可扫的 ASCII 码（仅首张，刷新码只记 URL）。
    const { WeChatBot } = await import("@wechatbot/wechatbot")
    fs.mkdirSync(this.dataDir, { recursive: true })
    // abort signal 是单实例生命周期的硬保证：gateway 热重启时 abort 旧 bot 的长轮询与登录链。
    // 没有它，旧实例和新实例会并行轮询同一账号，iLink 服务端会踢会话（-14 循环的根源）。
    this.#ac = new AbortController()
    const bot = new WeChatBot({
      storage: "file",
      storageDir: this.dataDir,
      logLevel: "silent",
      botAgent: "foreman-wechat/1.0",
      autoRelogin: true,
      signal: this.#ac.signal,
      loginCallbacks: {
        onQrUrl: (url) => {
          url = String(url ?? "")
          const firstOfBind = this.status.loginState !== "need-scan" && this.status.loginState !== "scanned"
          this.status.qrUrl = url
          this.status.loginState = "need-scan"
          if (firstOfBind || !this.#asciiQrLogged) {
            this.#asciiQrLogged = true
            this.log(`微信待扫码绑定：二维码已写入 /api/wechat/qr.svg（URL：${url}）`)
            this.#logAsciiQr(url)
          } else {
            this.log(`微信二维码已刷新（旧码过期），仍写 /api/wechat/qr.svg`)
          }
        },
        onScanned: () => {
          this.status.loginState = "scanned"
          this.log("微信二维码已扫，等待手机确认…")
        },
        onExpired: () => {
          // 二维码过期：SDK 会重新拉码再走 onQrUrl，这里只把状态拨回去等新码。
          if (this.status.loginState === "need-scan" || this.status.loginState === "scanned") {
            this.status.loginState = "need-scan"
            this.log("微信绑定二维码过期，正在刷新新码…")
          }
        },
      },
    })
    this.bot = bot
    bot.on("error", (e) => {
      this.status.error = String(e?.message || e)
      this.log(`微信通道错误：${e?.message || e}`)
    })
    bot.on("login", () => {
      // 登录完成（扫码确认或凭据恢复）：清掉二维码，面板回到已连接态。
      this.status.loginState = "ok"
      this.status.qrUrl = ""
      this.status.error = ""
      this.log("微信登录完成")
    })
    bot.on("session:expired", () => {
      this.status.loginState = "expired"
      // -14 在绑定前/被踢后会高频出现（SDK 自动重登循环），日志按 60s 限流，别刷屏。
      const now = Date.now()
      if (now - this.#lastExpiredLogAt > 60_000) {
        this.#lastExpiredLogAt = now
        this.log("微信会话过期（iLink -14），SDK 自动重登中…（若长期未恢复请在控制台重新扫码绑定）")
      }
    })
    bot.on("session:restored", () => {
      this.status.loginState = "ok"
      this.status.qrUrl = ""
      this.status.error = ""
      this.log("微信会话已恢复（免扫码）")
    })
    bot.on("poll:stop", () => {
      if (this.status.loginState === "ok") this.status.running = false
    })
    bot.on("poll:start", () => {
      if (this.status.loginState === "ok") this.status.running = true
    })
    bot.on("close", () => {
      this.status.running = false
    })
    bot.onMessage((msg) => this.onMessage(msg))
    // login+start 后台跑：首次绑定要人扫码（SDK 会停在等扫码几分钟），绝不能把服务启动
    // /面板保存卡在這里——进度全在 status（need-scan → scanned → ok）里，view()/控制台消费。
    this.#starting = bot
      .run()
      .then(() => {
        this.status.loginState = "ok"
        this.status.qrUrl = ""
        this.status.running = true
        this.log(`微信通道已启动：私聊 ${this.wechatCfg.allowUsers.length ? this.wechatCfg.allowUsers.length + " 人白名单" : "放行"}（iLink 长轮询，凭据在 ${this.dataDir}）`)
      })
      .catch((e) => {
        this.status.error = String(e?.message || e)
        this.status.running = false
        this.log(`微信通道启动失败：${e?.message || e}`)
      })
  }

  stop() {
    // abort 本实例的登录/轮询链（单实例硬保证），再走 SDK 优雅停机。
    this.#stopTypingLoop()
    try {
      this.#ac?.abort()
    } catch {}
    try {
      this.bot?.stop?.()
    } catch {}
    this.status.running = false
    return this.#starting?.finally?.(() => {}) ?? Promise.resolve()
  }

  view() {
    return { enabled: this.wechatCfg.enabled === true, dataDir: this.dataDir, ...this.status }
  }

  // 出站直发（Outbox wechat 渠道的 adapter）：bot.send 按 userId 主动发（24h 窗口内）。
  // text/markdown 都按微信文本消息发——markdown 修饰符原样保留（与飞书渠道同口径）。
  async sendOutbound({ chatId = "", userId = "", text = "", markdown = "" } = {}) {
    if (!this.bot) throw new Error("微信通道未启动（wechat.enabled=false 或启动失败），wechat 渠道不可外发")
    const target = String(chatId || userId || "").trim()
    if (!target) throw new Error("wechat 渠道外发需要 chatId 或 userId（微信发送者 id）")
    const body = String(text.trim() ? text : markdown)
    let r
    try {
      r = await this.bot.send(target, { text: body })
    } catch (e) {
      // ret=-2 是 iLink 拒收（常见=超 24h 主动窗/会话失效）：把语义带出来给 Outbox 落 last_error。
      throw new Error(`微信外发失败（${target}）：${e?.message || e}`)
    }
    // 回复已送达：熄灭该会话的「处理中」（agent 不回复的消息没有表态可过期，微信无对应物）。
    try {
      this.clearProcessing()
    } catch {}
    return r ?? {}
  }

  // 图片落盘：SDK 的 download 处理 CDN + AES 解密。存 <stateFile 同目录>/wechat-images/，
  // 文件名用 messageId（iLink uint64 字符串，文件名安全），扩展名按首个图片的 mime 映射。
  // SDK 的 download 返回形状文档未定死，这里做防御性提取（buffer/bytes/裸 Uint8Array 都认）。
  async saveImage(msg) {
    const dir = path.join(path.dirname(path.resolve(this.cfg.stateFile)), "wechat-images")
    fs.mkdirSync(dir, { recursive: true })
    const data = await this.bot.download(msg)
    const bytes = data?.buffer ?? data?.bytes ?? data
    if (!bytes || typeof bytes.length !== "number") throw new Error("download 返回里没有可写的字节")
    const mime = String(msg.images?.[0]?.mimeType ?? msg.images?.[0]?.mime ?? "").split(";")[0].trim().toLowerCase()
    const ext = IMAGE_EXT_BY_MIME[mime] || "png"
    const messageId = String(msg.messageId ?? msg.raw?.id ?? `img_${Date.now()}`)
    const filePath = path.join(dir, `${messageId}.${ext}`)
    fs.writeFileSync(filePath, bytes)
    return filePath
  }

  async onMessage(msg) {
    try {
      const verdict = classifyInboundWeChat(this.wechatCfg, {
        messageId: msg?.messageId ?? msg?.raw?.id,
        userId: msg?.userId,
        text: msg?.text,
        type: msg?.type,
        imageCount: Array.isArray(msg?.images) ? msg.images.length : 0,
      })
      this.status.lastInboundAt = nowIso()
      if (!verdict.accept) {
        this.status.rejected++
        this.log(`微信消息不收：${verdict.reason}，sender=${verdict.userId || "?"}（${verdict.messageId || "无 id"}）`)
        return
      }
      // 图片先落盘再入箱：worker 拿到的是带 imagePath 的文本事件，router agent 用 Read 看图。
      // 下载失败不入箱（重试 3 次后放弃），让发送者重发——入一条「下载失败」只会引来无效回复。
      let imagePath = ""
      if (verdict.image) {
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            imagePath = await this.saveImage(msg)
            break
          } catch (e) {
            if (attempt === 3) {
              this.log(`微信图片下载失败（已重试 3 次，不入箱）：${e?.message || e}（${verdict.messageId}）`)
              return
            }
            await new Promise((r) => setTimeout(r, 2000))
          }
        }
      }
      const inboxText = imagePath ? `${verdict.text} 图片已保存到：${imagePath}` : verdict.text
      // client 格式与 chat.send 的 cleanClientId 兼容（字母数字._:-）；持久层去重：
      // handler 失败/重启后 SDK 重投同一批，命中 dedupeKey 即丢弃并计 duplicates。
      const clientId = `wechat-${verdict.messageId}`.slice(0, 128)
      const result = this.ctx.inbox.enqueue({
        kind: "chat.message",
        text: inboxText,
        payload: {
          source: "wechat",
          chatType: verdict.chatType,
          chatId: verdict.chatId,
          senderId: verdict.senderId,
          clientId,
          sentAt: nowIso(),
          ...(imagePath ? { messageType: "image", imagePath } : {}),
        },
        dedupeKey: `chat:message:${clientId}`,
        dedupeMode: "forever",
      })
      if (result?.status === "dropped" || String(result?.reason ?? "").startsWith("duplicate")) {
        this.status.duplicates++
        return
      }
      this.status.accepted++
      this.log(`微信消息已入箱：${verdict.senderId}（${inboxText.length} 字${imagePath ? "，含图片" : ""}）`)
    } catch (e) {
      this.log(`微信消息处理失败：${e.message}`)
    }
  }

  // 终端可扫的 ASCII 二维码进 service.log（绑定是一次性动作，能接受日志里的大块字符画）。
  async #logAsciiQr(url) {
    if (!url) return
    try {
      const { default: QRCode } = await import("qrcode")
      const art = await QRCode.toString(url, { type: "terminal", small: true, margin: 1 })
      this.log(`微信绑定二维码：\n${art}`)
    } catch (e) {
      this.log(`二维码终端渲染失败（URL 仍可用）：${e?.message || e}`)
    }
  }
}
