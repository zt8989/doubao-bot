// 安全重启窗口（工单 #15）：重启 foreman 服务前确认没有在跑的子会话。
//
// 2026-11-26 与 2026-12-07 两次事故都是服务重启/提前收尾切断了在跑的编码会话；
// zcode 载体的会话虽常驻 herdr pane，但重启会丢掉 foreman 进程内的轮次跟踪
// （pollers/排队投递/执行链），在跑会话照样被「跟丢」。所以重启前必须等一个
// 没有 running 会话的窗口；有在跑会话就拒绝并列出会话名，或者 --wait 等窗口。
//
// 判定输入就是 `foreman tasks --json` 的结果（sessionTasks），与巡检看到的一致。
import { sessionTasks } from "./tasktree.mjs"

// 从 tasks 会话树里挑出在跑的会话（含会话名/角色/工单键，拒绝时列清单用）。
export function runningSessions(tasksResult) {
  const out = []
  const visit = (nodes) => {
    for (const node of nodes ?? []) {
      if (node?.state === "running") {
        out.push({
          convId: String(node.convId ?? ""),
          name: String(node.name ?? ""),
          roleName: String(node.roleName ?? ""),
          issueKey: String(node.issueKey ?? ""),
        })
      }
      visit(node?.children ?? [])
    }
  }
  visit(tasksResult?.sessions ?? [])
  return out
}

// 重启判定：无 running 会话才算安全。状态源不可用（carrier 读不到）不拦——
// 按票面口径只认「有 running 即拒绝」，但把 statusSource/statusError 带出去供 CLI 提示。
export function safeRestartDecision(tasksResult) {
  const running = runningSessions(tasksResult)
  return {
    safe: running.length === 0,
    running,
    statusSource: String(tasksResult?.statusSource ?? "unavailable"),
    statusError: String(tasksResult?.statusError ?? ""),
  }
}

// 等安全窗口：每 pollMs 查一次，查到无在跑会话即返回；超过 timeoutMs 放弃
// （返回最后一次判定）。check/sleep 都可注入，测试不真等。
export async function waitForSafeWindow({
  check,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = 2 * 60 * 60 * 1000,
  pollMs = 30000,
} = {}) {
  const started = Date.now()
  for (;;) {
    const decision = await check()
    if (decision.safe) return { ok: true, decision, waitedMs: Date.now() - started }
    if (Date.now() - started + pollMs > timeoutMs) {
      return { ok: false, reason: "timeout", decision, waitedMs: Date.now() - started }
    }
    await sleep(pollMs)
  }
}

// tasks --json 一轮（CLI 用）：构造最小 ctx 只为读账本与载体状态。
export async function tasksSnapshot(cfg, log = () => {}) {
  const { makeSessionAdapter } = await import("./workflow/adapters/session.mjs")
  return sessionTasks({ cfg, session: makeSessionAdapter(cfg, { log }) })
}
