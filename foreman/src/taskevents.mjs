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

export function taskUpdateText({ watcher = {}, phase = "", owner = "", finalText = "", missing = [] } = {}) {
  const lines = [
    "【Foreman · 工作会话状态变化】",
    `任务：${watcher.name || watcher.target || "（未命名）"}${watcher.target ? `（${watcher.target}）` : ""}`,
    `工单：${watcher.issueKey || "（未绑定）"}`,
    `状态：${phase}`,
    `归属 Agent：${owner}`,
    "",
    "这是任务状态与最终回复的可靠投递，不是业务结论。请由你结合提交、diff、测试和工单决定后续动作；是否开 PR、续跑和收尾均由编排智能体判断，Foreman 不自动补充业务决定。",
  ]
  if (phase === "unfinished" && missing.length) {
    lines.push("", "缺失项：", ...missing.map((m) => `- ${m}`))
    lines.push("收工条件不满足，这不是完成的交付：请按缺失项续问原会话补齐（foreman steer），不要按收工推进。")
  }
  if (["finished", "settled", "unfinished"].includes(phase)) {
    lines.push("", "最终回复原文：", String(finalText ?? "").trim() || "（会话没有可读取的最终回复）")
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
    coalesceKey: `task:${watcher.target}:update`,
  }, at)
  return { ...outcome, ok: true, owner, text }
}

const SESSION_GONE = /侧边栏里没有任务/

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
    if (["finished", "settled", "unfinished"].includes(p.phase)) {
      book.markNotified(p.taskId, p.fingerprint, { phase: p.phase, chars: String(p.finalText ?? "").length })
      book.markIdle(p.taskId, { fingerprint: p.fingerprint })
    }
  }
  return { ok: true, target: deliveredTarget, originalTarget: target, fallback, taskId: p.taskId, phase: p.phase }
}
