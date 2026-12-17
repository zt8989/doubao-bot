import { routerOnce } from "./core/router.mjs"
import { Book } from "./book.mjs"
import { issuePrs } from "./workspaces.mjs"

// 任务 → 所属 Agent 的唯一归属规则。优先使用工单绑定的编排，兼容补派监听与旧账本。
export function taskOwner(book, watcher = {}) {
  const issue = watcher.issueKey ? book.issue(watcher.issueKey) : null
  const session = watcher.name ? book.session(watcher.name) : null
  const router = book.data?.router?.convId ?? book.data?.inspector?.convId ?? ""
  const candidates = [
    issue?.orchestrator,
    watcher.parent,
    session?.parent,
    watcher.notifyTo,
    book.data?.orchestrator?.convId,
    router,
  ]
  const owner = candidates.map((v) => String(v ?? "").trim()).find((v) => v && v !== String(watcher.target ?? ""))
  return { owner: owner ?? "", viaInspector: Boolean(owner && owner === router && !issue?.orchestrator && !watcher.parent && !session?.parent && !watcher.notifyTo) }
}

// 收工前置校验（工单 #10）：工单绑定的编码会话投「收工」前，该单必须已有 PR（账本 prs[] 或老字段 pr）。
// 缺失就把 finished/settled 降级为 unfinished，附缺失项——不静默收工，路由据此续问原会话补齐。
// reviewer 会话不开 PR（role=reviewer），不参与校验；没绑工单的监听也不参与。
export function finishDeliveryGuard({ watcher = {}, issue = null, phase = "" } = {}) {
  const base = { phase: String(phase ?? ""), missing: [] }
  if (!["finished", "settled"].includes(base.phase)) return base
  const w = watcher ?? {}
  if (String(w.role ?? "").trim() === "reviewer") return base
  const key = String(w.issueKey ?? "").trim()
  if (!key) return base
  if (issuePrs(issue ?? {}, String(w.repo ?? "")).length) return base
  return {
    phase: "unfinished",
    missing: [`${key} 还没有任何 PR（没 push 或没 foreman pr open），交付不完整`],
  }
}

// 通知正文=最后一轮结论原文（2026-12-10 用户拍板「只给结论」）：头部留定位四行，正文直接放
// 结论/失败原因，没有指导性套话（结论怎么处置是 router 提示词的事）。unfinished 的缺失项是
// 数据不是套话，照留。
export function taskUpdateText({ watcher = {}, phase = "", owner = "", finalText = "", missing = [] } = {}) {
  const lines = [
    "【Foreman · 工作会话状态变化】",
    `任务：${watcher.name || watcher.target || "（未命名）"}${watcher.target ? `（${watcher.target}）` : ""}`,
    `工单：${watcher.issueKey || "（未绑定）"}`,
    `状态：${phase}`,
    `归属 Agent：${owner}`,
    "",
  ]
  if (phase === "unfinished" && missing.length) {
    lines.push("缺失项：", ...missing.map((m) => `- ${m}`), "")
  }
  if (["finished", "settled", "unfinished"].includes(phase)) {
    lines.push(String(finalText ?? "").trim() || "（会话没有可读取的最终回复）")
  } else if (phase === "failed") {
    lines.push(String(finalText ?? "").trim() || "（载体未给出失败原因）")
  }
  return lines.join("\n")
}

// 只入持久 Inbox。调用方不得在 enqueue 成功后提前 markIdle/markNotified；这些账本由 Worker 送达后推进。
// running（还在跑）与 gone（多为正常归档）都不是业务结论：一律不投递，编排只收 finished/settled。
export function enqueueTaskUpdate(ctx, { watcher, phase, fingerprint = "", finalText = "", missing = [], observedAt = new Date() } = {}) {
  const name = String(phase ?? "")
  if (name === "running" || name === "gone") return { ok: false, reason: `${name}-not-notified` }
  if (!ctx.inbox) return { ok: false, reason: "no-inbox" }
  const book = ctx.book ?? ctx.bookFactory?.()
  if (!book) throw new Error("task.update 缺少账本")
  const { owner, viaInspector: viaRouter } = taskOwner(book, watcher)
  if (!owner) return { ok: false, reason: "no-owner" }
  const at = observedAt instanceof Date ? observedAt : new Date(observedAt)
  const stamp = at.toISOString()
  const text = taskUpdateText({ watcher, phase, owner, finalText, missing })
  const outcome = ctx.inbox.enqueue({
    kind: "task.update",
    text,
    payload: {
      taskId: String(watcher.target ?? ""),
      taskName: String(watcher.name ?? watcher.target ?? ""),
      issueKey: String(watcher.issueKey ?? ""),
      repo: String(watcher.repo ?? ""),
      number: watcher.number ?? null,
      owner,
      viaRouter,
      viaInspector: viaRouter, // 旧事件字段兼容
      phase,
      fingerprint,
      finalText: String(finalText ?? ""),
      missing: Array.isArray(missing) ? missing.map((m) => String(m)) : [],
      observedAt: stamp,
    },
    dedupeKey: `task:${watcher.target}:${phase}:${fingerprint || stamp}`,
    // 2026-12-11 用户令：状态汇报类 1 分钟合并同组分批——append 累积（payload.reported 逐条记账），
    // available_at 顺延 1 分钟滚动窗，窗内的多会话结论合并成一条投给 router；Chat 用户消息不受影响（实时）。
    coalesceKey: "task:batch:update",
    coalesceMode: "append",
    availableAt: new Date(Date.now() + Math.max(0, Number(ctx.cfg?.taskUpdateBatchMs ?? 60000))).toISOString(),
  }, at)
  return { ...outcome, ok: true, owner, text }
}

// ---- watcher 生命周期闭环（2026-12-17 用户令）----
// 被监听进程退出（归档/pane 关闭/空闲退进程/TUI 外部退出）：
// ① 推一条 watch.exit 入箱（投 notifyTo，解析不到回落 router）；② 自动摘掉监听行。
// 入箱成功才允许摘行（至少一次）；摘行 + dedupe 永久键共同保证同一 watcher 只推一次。

// 退出事件文案：定位行 + 退出原因与检测时间；退出本身就是信息，不带结论正文。
export function watchExitText({ watcher = {}, owner = "", reason = "", at = new Date() } = {}) {
  return [
    "【Foreman · 会话进程退出】",
    `任务：${watcher.name || watcher.target || "（未命名）"}${watcher.target ? `（${watcher.target}）` : ""}`,
    `工单：${watcher.issueKey || "（未绑定）"}`,
    `归属 Agent：${owner}`,
    `退出：${reason || "unknown"}（检测于 ${at.toISOString()}）`,
  ].join("\n")
}

// 退出事件入箱：owner 与收工回投同源（taskOwner：notifyTo → 编排 → router）。
// dedupeMode forever：同一 target 的退出事件跨重启只推一次（paneId 每 pane 唯一，不会误伤新会话）。
// 投递按 owner 合并分批（coalesceKey 带 owner，不同收件人绝不混批；task close 连环归档
// 多个 agent 时合并成一条），事件本体即时入箱可见，送达走与 task.update 相同的滚动窗。
export function enqueueWatchExit(ctx, { watcher, reason = "", detectedAt = new Date() } = {}) {
  if (!ctx.inbox) return { ok: false, reason: "no-inbox" }
  const book = ctx.book ?? ctx.bookFactory?.()
  if (!book) return { ok: false, reason: "no-book" }
  const target = String(watcher?.target ?? "").trim()
  if (!target) return { ok: false, reason: "bad-target" }
  const { owner, viaInspector: viaRouter } = taskOwner(book, watcher)
  if (!owner) return { ok: false, reason: "no-owner" }
  const at = detectedAt instanceof Date ? detectedAt : new Date(detectedAt)
  const text = watchExitText({ watcher, owner, reason, at })
  const outcome = ctx.inbox.enqueue({
    kind: "watch.exit",
    text,
    payload: {
      taskId: target,
      taskName: String(watcher.name ?? target),
      issueKey: String(watcher.issueKey ?? ""),
      owner,
      viaRouter,
      notifyTo: String(watcher.notifyTo ?? ""),
      reason: String(reason ?? ""),
      detectedAt: at.toISOString(),
    },
    dedupeKey: `watch.exit:${target}`,
    dedupeMode: "forever",
    coalesceKey: `watch.exit:${owner}`,
    coalesceMode: "append",
    availableAt: new Date(Date.now() + Math.max(0, Number(ctx.cfg?.taskUpdateBatchMs ?? 60000))).toISOString(),
  }, at)
  // duplicate（永久去重命中）也算入箱成功：事件早已持久化，调用方可以放心摘行。
  return { ...outcome, ok: true, owner, text }
}

// Worker 的 watch.exit handler：queue 给归属 Agent；归属会话不在侧边栏时兜底交路由。
// 监听行在入箱成功时已摘除，这里不需要再推进任何监听账本。
export async function deliverWatchExit(ctx, event) {
  const p = event.payload ?? {}
  const target = String(p.owner ?? "").trim()
  if (!target) throw new Error("watch.exit 缺少归属 Agent")
  if (target === String(p.taskId ?? "")) throw new Error("watch.exit 不能投递给被监听任务自己")
  if (p.viaRouter) {
    const delivered = await routeTaskUpdate(ctx, event)
    return { ok: true, target: delivered.convId || target }
  }
  if (typeof ctx.session?.queue !== "function") throw new Error("会话适配器 queue 不可用")
  try {
    await ctx.session.queue(target, event.text)
  } catch (error) {
    if (!SESSION_GONE.test(String(error?.message ?? error))) throw error
    const delivered = await routeTaskUpdate(ctx, event, { fallbackFrom: target })
    ctx.log?.(`watch.exit 归属会话不在侧边栏，已兜底投递 router agent：${target}`)
    return { ok: true, target: delivered.convId || target, fallback: true }
  }
  return { ok: true, target }
}

// ---- 收工有效性三修（2026-12-09 路由实证的三类可靠性缺口）----

// A·假收工过滤（researcher-1030 案例）：会话刚 open、模型尚未作答（累计 0 token），
// info.messages 里没有任何 assistant 输出，lastReply 只是 dws 兜底回显的用户任务包全文
// （出生画面）。这不是业务结论：投出去路由会误判会话死亡、重派造成双跑。
// 空回复与读不到 messages 的老驱动不拦（保持原行为）。
export function finalReplyUnborn(info = null) {
  const text = String(info?.lastReply ?? "").trim()
  if (!text) return false
  const messages = Array.isArray(info?.messages) ? info.messages : null
  if (!messages) return false
  const isAssistant = (m) => ["assistant", "bot", "ai"].includes(String(m?.role ?? m?.from ?? "").trim().toLowerCase())
  return !messages.some(isAssistant)
}

// B·Turn failed 形态（specs-139 编码 1504 / 审查-1424 案例）：载体把这轮判 finished，
// 但最终回复是中断文案——不是交付，路由必须人工 steer 才能续跑。
const TURN_FAILED_SHAPE = /turn failed|the reply ended before it was complete/i

export function turnFailedShape(finalText = "") {
  return TURN_FAILED_SHAPE.test(String(finalText ?? ""))
}

// 自动续跑 steer 文本模板：从中断点接着原任务包交付。
export const TURN_FAILED_RESUME_TEXT = "刚才一轮中断了，请从中断点继续完成并按原任务包交付。"

// 自动续跑用完仍中断：投「需人工介入」，缺失项带中断点摘要。
export function turnFailedMissing(finalText = "", attempts = 0) {
  const tail = String(finalText ?? "").trim().replace(/\s+/g, " ").slice(-300)
  const head = attempts > 0
    ? `会话轮次中断（Turn failed）：已自动续跑 ${attempts} 次仍中断，需人工介入接手续跑`
    : "会话轮次中断（Turn failed）：自动续跑未启用或失败，需人工介入接手续跑"
  return tail ? `${head}；中断点摘要：…${tail}` : head
}

// C·回投滞留告警（编码-684 / 验收-1123 / 审查-1418 案例）：结论已入箱却迟迟没送达
// （Worker 反复重试、router 会话堵住、事件滞留），路由只能手动 watch poll 或翻 replyTail。
// 滞留超过 N 分钟（notify.deliveryAlertMinutes，默认 5，false 关闭）主动提醒路由一次；
// 出生画面（A 判定 unborn）挂起超时也走同一条通道提醒。同一事件/会话只告警一次。
export function deliveryAlertConfig(cfg = {}) {
  const enabled = cfg?.notify?.deliveryAlert !== false
  const raw = Number(cfg?.notify?.deliveryAlertMinutes ?? 5)
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : 5
  return { enabled, minutes }
}

export async function sweepDeliveryAlerts(ctx, { now = new Date(), watchers = [] } = {}) {
  const log = ctx?.log ?? (() => {})
  const { enabled, minutes } = deliveryAlertConfig(ctx?.cfg ?? {})
  if (!enabled) return { ok: true, skipped: "disabled", alerted: 0 }
  if (!ctx?.inbox || typeof ctx.inbox.list !== "function") return { ok: true, skipped: "no-inbox", alerted: 0 }
  const notify = ctx.notifyRouter ?? ctx.notifyInspector
  if (typeof notify !== "function") return { ok: true, skipped: "no-notify", alerted: 0 }
  const book = ctx.book ?? (ctx.cfg?.stateFile ? new Book(ctx.cfg.stateFile) : null)
  if (!book) return { ok: true, skipped: "no-book", alerted: 0 }
  const cutoff = now.getTime() - minutes * 60000
  let alerted = 0
  const stuck = ctx.inbox.list({ limit: 200 }).filter((event) =>
    event.kind === "task.update"
    && ["pending", "processing"].includes(event.status)
    && Number.isFinite(Date.parse(event.createdAt ?? "")) && Date.parse(event.createdAt) <= cutoff)
  for (const event of stuck) {
    const alertKey = `inbox:${event.id}`
    if (book.deliveryAlerts[alertKey]) continue
    const p = event.payload ?? {}
    const lastError = String(event.lastError ?? "").trim()
    const text = [
      "【Foreman · 回投滞留告警】",
      `任务：${p.taskName || p.taskId || "（未命名）"}（工单 ${p.issueKey || "未绑定"}）`,
      `状态：${p.phase || "?"} 的结论已入箱超过 ${minutes} 分钟仍未送达（Inbox 事件 #${event.id}，已尝试 ${event.attempts} 次${lastError ? `，最后错误：${lastError}` : ""}）。`,
      "请用 foreman sessions 查 replyTail 或用 foreman message 补交，别让结论丢在队列里。",
    ].join("\n")
    await notify(text)
    book.markDeliveryAlert(alertKey, { taskId: String(p.taskId ?? ""), phase: String(p.phase ?? "") })
    alerted++
    log(`回投滞留告警 ${p.taskName || p.taskId}：事件 #${event.id} 滞留超过 ${minutes} 分钟，已提醒路由`)
  }
  // 出生画面超时：判定 unborn 后一直没动静（轮次没启动），超时提醒路由处置。
  for (const w of watchers) {
    if (!w?.target) continue
    const led = book.notified[String(w.target)] ?? {}
    if (led.observedPhase !== "unborn" || led.gone) continue
    const at = Date.parse(led.observedAt ?? "")
    if (!Number.isFinite(at) || at > cutoff) continue
    const alertKey = book.unbornAlertKey(w.target)
    if (book.deliveryAlerts[alertKey]) continue
    const text = [
      "【Foreman · 假收工超时告警】",
      `任务：${w.name || w.target}（${w.target}）（工单 ${w.issueKey || "未绑定"}）`,
      `状态：任务包投出后超过 ${minutes} 分钟仍没有任何模型输出（出生画面判定于 ${led.observedAt}），轮次可能没启动。`,
      "请用 foreman sessions 查 replyTail 或用 foreman message 补交/重派。",
    ].join("\n")
    await notify(text)
    book.markDeliveryAlert(alertKey, { taskId: String(w.target) })
    alerted++
    log(`假收工超时告警 ${w.name || w.target}：超过 ${minutes} 分钟无模型输出，已提醒路由`)
  }
  return { ok: true, alerted }
}

// 归属会话已消失：不在侧边栏（dws）或账本里没有条目（zcode 载体被清/切换），都触发 router 兜底。
const SESSION_GONE = /侧边栏里没有任务|账本里没有会话/

async function routeTaskUpdate(ctx, event, { fallbackFrom = "" } = {}) {
  const text = fallbackFrom
    ? [
        "【Foreman · 任务更新路由兜底】",
        `原归属 Agent ${fallbackFrom} 不在载体侧边栏，无法 queue。请接管以下任务更新，核对原编排是否已归档或失联，再决定重派、续跑或其他后续动作。`,
        String(event.text ?? ""),
      ].join("\n\n")
    : event.text
  const delivered = await routerOnce(ctx, { force: true, scheduled: false, notices: [text] })
  if (!delivered?.ok || delivered.skipped) {
    throw new Error(delivered?.error || `router agent 未接收 task.update：${delivered?.skipped || "unknown"}`)
  }
  return delivered
}

// Worker 的唯一 task.update handler：优先 queue 给所属 Agent；原会话已从侧边栏消失时兜底交路由。
export async function deliverTaskUpdate(ctx, event) {
  const p = event.payload ?? {}
  const target = String(p.owner ?? "").trim()
  if (!target) throw new Error("task.update 缺少归属 Agent")
  if (target === String(p.taskId ?? "")) throw new Error("task.update 不能投递给被监听任务自己")
  let deliveredTarget = target
  let fallback = false
  if (p.viaRouter || p.viaInspector) {
    const delivered = await routeTaskUpdate(ctx, event)
    deliveredTarget = delivered.convId || target
  } else {
    if (typeof ctx.session?.queue !== "function") throw new Error("会话适配器 queue 不可用")
    try {
      await ctx.session.queue(target, event.text)
    } catch (error) {
      if (!SESSION_GONE.test(String(error?.message ?? error))) throw error
      const delivered = await routeTaskUpdate(ctx, event, { fallbackFrom: target })
      deliveredTarget = delivered.convId || target
      fallback = true
      ctx.log?.(`task.update 原归属会话不在侧边栏，已兜底投递 router agent：${target}`)
    }
  }
  const book = ctx.book ?? ctx.bookFactory?.() ?? new Book(ctx.cfg.stateFile)
  if (book) {
    book.clearIdle(p.taskId)
    // 只投递 finished/settled：gone 由 pollOnce 落账本、不清除，会话重新出现时由 pollOnce 清 gone。
    book.clearGone(p.taskId)
    if (typeof book.markSteer === "function") {
      book.markSteer(deliveredTarget, { kind: `task:${p.phase || "update"}`, chars: String(event.text ?? "").length })
    }
    book.markTaskObserved(p.taskId, p.phase, { fingerprint: p.fingerprint })
    // finished/settled：正常结论；failed：master 侧失败原因结论；unfinished：followups 侧
    // 缺 PR 降级 / Turn failed 用完上限的「需人工介入」——四类都已投递，都落账本防重投。
    if (["finished", "settled", "failed", "unfinished"].includes(p.phase)) {
      book.markNotified(p.taskId, p.fingerprint, { phase: p.phase, chars: String(p.finalText ?? "").length })
      book.markIdle(p.taskId, { fingerprint: p.fingerprint })
    }
    // 合并分批（2026-12-11）：批量事件里可能串了多条来源会话——逐条记账（免重）。
    // 漏记一条，那条会话的结论就会在下一轮轮询被重复投递。
    const reported = Array.isArray(p.reported) ? p.reported : []
    for (const entry of reported) {
      if (!entry?.taskId || entry.taskId === p.taskId) continue
      book.clearIdle(entry.taskId)
      book.clearGone(entry.taskId)
      if (["finished", "settled", "failed", "unfinished"].includes(entry.phase)) {
        book.markNotified(entry.taskId, entry.fingerprint, { phase: entry.phase, chars: String(entry.finalText ?? "").length })
        book.markIdle(entry.taskId, { fingerprint: entry.fingerprint })
      }
    }
  }
  return { ok: true, target: deliveredTarget, originalTarget: target, fallback, taskId: p.taskId, phase: p.phase }
}
