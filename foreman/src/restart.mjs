// 安全重启窗口（工单 #15）：重启 foreman 服务前确认没有在跑的子会话。
//
// 2026-11-26 与 2026-12-07 两次事故都是服务重启/提前收尾切断了在跑的编码会话；
// zcode 载体的会话虽常驻 herdr pane，但重启会丢掉 foreman 进程内的轮次跟踪
// （pollers/排队投递/执行链），在跑会话照样被「跟丢」。所以重启前必须等一个
// 没有 running 会话的窗口；有在跑会话就拒绝并列出会话名，或者 --wait 等窗口。
//
// 判定输入是载体 runningMap 快照（sessionsSnapshot）：在跑会话的键/名清单。

// 从快照里挑出在跑会话（拒绝重启时列清单用）。
export function runningSessions(snapshot) {
  return (snapshot?.running ?? []).map((x) => ({
    convId: String(x?.convId ?? ""),
    name: String(x?.name ?? ""),
    roleName: String(x?.roleName ?? ""),
    issueKey: String(x?.issueKey ?? ""),
  }))
}

// 重启判定：无 running 会话才算安全。状态源不可用（carrier 读不到）不拦——
// 按票面口径只认「有 running 即拒绝」，但把 statusSource/statusError 带出去供 CLI 提示。
export function safeRestartDecision(snapshot) {
  const running = runningSessions(snapshot)
  return {
    safe: running.length === 0,
    running,
    statusSource: String(snapshot?.statusSource ?? "unavailable"),
    statusError: String(snapshot?.statusError ?? ""),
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

// runningMap 快照一轮（CLI 用）：构造最小 ctx 只为读载体状态。
export async function sessionsSnapshot(cfg, log = () => {}) {
  const { makeSessionAdapter } = await import("./workflow/adapters/session.mjs")
  const adapter = makeSessionAdapter(cfg, { log })
  try {
    const map = await adapter.runningMap()
    const seen = new Set()
    const running = []
    for (const [key, shape] of Object.entries(map ?? {})) {
      if (shape?.running !== true) continue
      const name = String(shape?.title ?? key)
      if (seen.has(name)) continue
      seen.add(name)
      running.push({ convId: String(key), name, roleName: "", issueKey: "" })
    }
    return { ok: true, statusSource: "runningMap", statusError: "", running }
  } catch (e) {
    return { ok: true, statusSource: "unavailable", statusError: String(e?.message ?? e).slice(0, 160), running: [] }
  } finally {
    try {
      adapter.driver?.dispose?.()
    } catch {}
  }
}
