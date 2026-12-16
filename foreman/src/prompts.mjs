// 会话提示词小的公共片段：运行环境附录（飞书/微信通道状态与回投目标）。
// 运行环境附录：创建会话时现采现注（飞书/微信通道状态与回投目标等），配置改动即时生效、与服务重启解耦。
// 纯数据入参（调用方从 cfg/网关现采），本模块不感知 ctx。
export function runtimeEnvSection({ feishu = null, wechat = null } = {}) {
  const lines = []
  if (feishu?.enabled) {
    lines.push("## 运行环境（本会话创建时现采，均为最新值）", `- 飞书通道：已启用（长连接入站${feishu.appId ? `，app ${feishu.appId}` : ""}${feishu.running === false ? "，当前未运行" : ""}）`)
    if ((feishu.groups?.high ?? []).length) lines.push(`- 全收群 chatId：${feishu.groups.high.join("、")}`)
    if (feishu.botOpenId) lines.push(`- 机器人 open_id：${feishu.botOpenId}`)
    lines.push('- 给用户发飞书消息：`foreman send --type feishu --chat-id <chatId> --markdown "<内容>"`（chatId 用消息来源附带的 id，或上面的全收群）')
  }
  if (wechat?.enabled) {
    lines.push("", `- 微信通道：已启用（iLink 长轮询入站，仅私聊${wechat.running === false ? "，当前未运行" : ""}${wechat.loggedIn === false ? "，等待扫码绑定" : ""}）`)
    lines.push('- 给用户发微信消息：`foreman send --type wechat --chat-id <发送者id> --markdown "<内容>"`（发送者 id 用微信消息来源附带的 chatId；iLink 只允许在最近 24h 内有来消息的会话主动发）')
  }
  return lines.join("\n")
}
