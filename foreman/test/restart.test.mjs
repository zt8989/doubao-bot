// 安全重启窗口（工单 #15）：载体 runningMap 无在跑会话才允许重启。
import test from "node:test"
import assert from "node:assert/strict"
import { runningSessions, safeRestartDecision, waitForSafeWindow } from "../src/restart.mjs"

function snapshot(running, over = {}) {
  return { ok: true, statusSource: "runningMap", statusError: "", running, ...over }
}

test("runningSessions：只收在跑会话，idle 不在 running 清单里就不拦", () => {
  const snap = snapshot([
    { convId: "conv-coder", name: "编码A", roleName: "编码智能体", issueKey: "o/r#1" },
    { convId: "conv-gone", name: "归档的", roleName: "", issueKey: "" },
  ])
  assert.deepEqual(runningSessions(snap), [
    { convId: "conv-coder", name: "编码A", roleName: "编码智能体", issueKey: "o/r#1" },
    { convId: "conv-gone", name: "归档的", roleName: "", issueKey: "" },
  ])
  assert.deepEqual(runningSessions(snapshot([])), [])
})

test("safeRestartDecision：无 running 才 safe；状态源信息透传", () => {
  const busy = safeRestartDecision(snapshot([{ convId: "b", name: "B" }]))
  assert.equal(busy.safe, false)
  assert.equal(busy.running.length, 1)
  assert.equal(busy.running[0].convId, "b")
  assert.equal(busy.statusSource, "runningMap")

  const calm = safeRestartDecision(snapshot([]))
  assert.equal(calm.safe, true)
  assert.deepEqual(calm.running, [])

  // 状态源不可用（carrier 读不到）：不拦，但如实带出，CLI 提示「无法确认」
  const unverifiable = safeRestartDecision({ ok: true, statusSource: "unavailable", statusError: "读侧边栏失败", running: [] })
  assert.equal(unverifiable.safe, true)
  assert.equal(unverifiable.statusSource, "unavailable")
  assert.equal(unverifiable.statusError, "读侧边栏失败")
})

test("waitForSafeWindow：等到安全窗口即返回；超时放弃并带回最后一次判定", async () => {
  const decisions = [
    { safe: false, running: [{ convId: "a", name: "A" }] },
    { safe: false, running: [{ convId: "a", name: "A" }] },
    { safe: true, running: [] },
  ]
  let calls = 0
  const waited = await waitForSafeWindow({
    check: async () => decisions[calls++] ?? decisions.at(-1),
    sleep: async () => {},
    timeoutMs: 60000,
    pollMs: 1,
  })
  assert.equal(waited.ok, true)
  assert.equal(calls, 3, "查到安全那次就停，不再多查")

  calls = 0
  const timedOut = await waitForSafeWindow({
    check: async () => ({ safe: false, running: [{ convId: "a", name: "A" }] }),
    sleep: async () => {},
    timeoutMs: 5,
    pollMs: 10,
  })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.reason, "timeout")
  assert.deepEqual(timedOut.decision.running, [{ convId: "a", name: "A" }], "超时也要带回最后判定，CLI 能列出会话名")
})
