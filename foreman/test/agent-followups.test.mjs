// 可靠性三修（2026-12-09 路由全天 firsthand 实证的三类缺口）：
// A·假收工投递过滤（researcher-1030：出生画面被当最终回复投给路由，误判死亡重派双跑）；
// B·Turn failed 自动续跑（specs-139 编码 1504 / 审查-1424：中断形态无最终回复，必须人工 steer）；
// C·回投滞留告警（编码-684 / 验收-1123 / 审查-1418：结论入箱后滞留丢失，路由只能手动翻账本）。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pollOnce, turnFailedAutoResumeMax } from "../src/service.mjs"
import { Book } from "../src/book.mjs"
import { InboxStore, AgentWorker } from "../src/core/inbox.mjs"
import { deliverTaskUpdate, finalReplyUnborn, turnFailedShape, turnFailedMissing, TURN_FAILED_RESUME_TEXT, sweepDeliveryAlerts } from "../src/taskevents.mjs"

// ---- 真实案例 fixture ----

// A：researcher-1030。会话刚 open、模型尚未作答（累计 0 token），trajectory 里最后一条
// 是用户任务包，info.messages 没有任何 assistant 输出段——lastReply 只是任务包全文回显。
const TASK_PACKAGE_1030 = [
  "# 任务包：researcher 诊断——gitea 评论 403 根因",
  "",
  "先完整阅读你的提示词文件，严格遵照执行。",
  "## 边界",
  "- 禁重启服务生效；禁改 dws/adapters 单元",
  "## 交付",
  "1. 修法实现 + 单测 + commit + push",
].join("\n")
const BIRTH_1030_STATUS = { streaming: false, finished: true, chars: TASK_PACKAGE_1030.length, head: TASK_PACKAGE_1030.slice(0, 160), tail: TASK_PACKAGE_1030.slice(-600), status: "ok" }
const BIRTH_1030_INFO = { lastReply: TASK_PACKAGE_1030, messages: [{ role: "user", text: TASK_PACKAGE_1030 }] }

// B：specs-139 编码 1504。轮次中断形态——正文戛然而止，跟着载体的中断文案。
const TURN_FAILED_139 = "已完成 foreman ws add 与分支创建，接下来实现主流程…\n\nTurn failed\n\nThe reply ended before it was complete."
const FAILED_139_STATUS = { streaming: false, finished: true, chars: TURN_FAILED_139.length, head: TURN_FAILED_139.slice(0, 160), tail: TURN_FAILED_139.slice(-600), status: "ok" }
const FAILED_139_INFO = { lastReply: TURN_FAILED_139, messages: [{ role: "assistant", text: TURN_FAILED_139, finished: true }] }

// 正常收工回复（模型真实作答后的形态）。
const DONE_STATUS = { streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }
const DONE_INFO = { lastReply: "改完了，已 commit 并 push。", messages: [{ role: "assistant", text: "改完了，已 commit 并 push。" }] }

function mkCtx({ status, info, runningMap, notify, ...cfgExtra } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-followups-"))
  const cfg = {
    stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0,
    notify: { enabled: true, session: "boss", maxAttempts: 2, events: ["done"], ...notify },
    deliver: { mode: "existing" },
    ...cfgExtra,
  }
  const book = new Book(cfg.stateFile)
  book.setWatch({ target: "conv-a", name: "编码-1030", issueKey: "demo/demo#1", repo: "demo/demo", number: 1, notifyTo: "boss", role: "coder" })
  book.setIssue("demo/demo#1", { state: "working", orchestrator: "conv-orch", prs: [{ repo: "demo/demo", pr: 12, prUrl: "" }] })
  const calls = { status: 0, info: 0, steer: [], queued: [], alerts: [] }
  const inbox = new InboxStore(new DatabaseSync(path.join(dir, "console.db")))
  const ctx = {
    cfg,
    inbox,
    book,
    state: { polling: false, watchers: new Map(), dwsErrors: 0, notifiedCount: 0 },
    log: () => {},
    gitea: {},
    notifyRouter: async (text) => { calls.alerts.push(text); return { ok: true } },
    session: {
      runningMap: runningMap ?? (async () => ({ "conv-a": { running: false, title: "编码-1030" } })),
      status: async (...a) => { calls.status++; return typeof status === "function" ? status(...a) : status },
      info: async () => { calls.info++; return typeof info === "function" ? info() : info },
      steer: async (target, text) => { calls.steer.push({ target, text }); return { ok: true } },
      queue: async (target, text) => { calls.queued.push({ target, text }) },
    },
  }
  const worker = new AgentWorker({ store: inbox, retryMs: 0, handlers: { "task.update": async (batch) => {
    for (const event of batch) await deliverTaskUpdate(ctx, event)
  } } })
  return { ctx, calls, dir, inbox, book, drain: () => worker.runOnce() }
}

function cleanup({ dir, inbox }) {
  inbox.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
}

// ---- A·假收工投递过滤 ----

test("A·纯函数：出生画面（无 assistant 输出）判 unborn，真实回复/老驱动不拦", () => {
  assert.equal(finalReplyUnborn(BIRTH_1030_INFO), true, "1030 出生画面：只有用户任务包回显")
  assert.equal(finalReplyUnborn(FAILED_139_INFO), false, "中断文案也是模型输出，不归 A 管")
  assert.equal(finalReplyUnborn(DONE_INFO), false)
  assert.equal(finalReplyUnborn({ lastReply: "" }), false, "空回复走原有「没有最终回复」路径")
  assert.equal(finalReplyUnborn(null), false, "info 读失败不拦")
  assert.equal(finalReplyUnborn({ lastReply: "有字但读不到 messages" }), false, "老驱动没有 messages 不拦")
})

test("A·researcher-1030：出生画面不投递、不置 finished，落 unborn 等模型真实作答后再投", async () => {
  let running = false
  let phase = "birth"
  const t = mkCtx({
    runningMap: async () => ({ "conv-a": { running, title: "编码-1030" } }),
    status: () => (phase === "birth" ? BIRTH_1030_STATUS : DONE_STATUS),
    info: () => (phase === "birth" ? BIRTH_1030_INFO : DONE_INFO),
  })
  try {
    const r = await pollOnce(t.ctx)
    assert.equal(r.checked, 1)
    assert.equal(t.calls.queued.length, 0, "出生画面不入箱、不投递")
    assert.equal(t.inbox.list({ status: "pending" }).filter((e) => e.kind === "task.update").length, 0)
    const led = new Book(t.ctx.cfg.stateFile).notified["conv-a"]
    assert.equal(led.observedPhase, "unborn", "账本记 unborn，不置 finished")
    assert.equal(led.idle, true, "落 idle：不逐轮重复读 info（避免反复拽窗口）")
    assert.equal(t.ctx.state.watchers.get("conv-a").lastPhase, "unborn")

    // 模型开始干活：侧边栏 running 唤醒；真实作答收工后按正常结论投递。
    running = true
    await pollOnce(t.ctx)
    assert.equal(new Book(t.ctx.cfg.stateFile).notified["conv-a"].idle, false, "running 清掉 idle")
    running = false
    phase = "done"
    await pollOnce(t.ctx)
    await t.drain()
    assert.equal(t.calls.queued.length, 1)
    assert.match(t.calls.queued[0].text, /改完了，已 commit 并 push。/, "投的是真实结论")
    assert.doesNotMatch(t.calls.queued[0].text, /任务包：researcher 诊断/, "出生画面永远不该出现在结论里")
  } finally {
    cleanup(t)
  }
})

// ---- B·Turn failed 自动续跑 ----

test("B·纯函数：139 中断形态识别 + steer 模板 + 缺失项摘要", () => {
  assert.equal(turnFailedShape(TURN_FAILED_139), true)
  assert.equal(turnFailedShape("Turn failed"), true)
  assert.equal(turnFailedShape("the reply ended before it was complete"), true)
  assert.equal(turnFailedShape("改完了，已提交。"), false)
  assert.equal(TURN_FAILED_RESUME_TEXT, "刚才一轮中断了，请从中断点继续完成并按原任务包交付。")
  assert.match(turnFailedMissing(TURN_FAILED_139, 1), /已自动续跑 1 次仍中断，需人工介入/)
  assert.match(turnFailedMissing(TURN_FAILED_139, 1), /中断点摘要：/)
})

test("B·specs-139：中断形态先自动 steer 续跑一次；再中断不续跑、投「需人工介入」带中断点摘要", async () => {
  // 宽限 0：模拟「续跑轮已结束、读到仍是同形态中断文案」的判定时刻。
  const t = mkCtx({ status: FAILED_139_STATUS, info: FAILED_139_INFO, notify: { turnFailedResumeGraceSeconds: 0 } })
  try {
    const r1 = await pollOnce(t.ctx)
    assert.equal(r1.steered, 1, "第一轮：自动续跑计数")
    assert.equal(t.calls.steer.length, 1, "只 steer 一次")
    assert.equal(t.calls.steer[0].target, "conv-a")
    assert.equal(t.calls.steer[0].text, TURN_FAILED_RESUME_TEXT, "续跑用模板文本")
    assert.equal(t.calls.queued.length, 0, "续跑轮不投递中断文案")
    let led = new Book(t.ctx.cfg.stateFile).notified["conv-a"]
    assert.equal(led.autoSteer.count, 1, "账本记自动续跑次数")
    assert.equal(led.autoSteer.fingerprint, led.observedFingerprint || led.fingerprint, "留指纹")

    // 续跑轮仍以同样形态中断（新指纹同文案，这里同指纹等价复现）→ 不再 steer，投需人工介入。
    const r2 = await pollOnce(t.ctx)
    assert.equal(t.calls.steer.length, 1, "上限 1 次：不再自动续跑（防循环）")
    assert.equal(r2.steered, 0)
    assert.equal(t.inbox.list({ status: "pending" }).filter((e) => e.kind === "task.update").length, 1, "改投需人工介入事件")
    await t.drain()
    assert.equal(t.calls.queued.length, 1)
    assert.match(t.calls.queued[0].text, /状态：unfinished/)
    assert.match(t.calls.queued[0].text, /已自动续跑 1 次仍中断，需人工介入/)
    assert.match(t.calls.queued[0].text, /中断点摘要：/, "告警带中断点摘要")
    assert.match(t.calls.queued[0].text, /Turn failed/)
    led = new Book(t.ctx.cfg.stateFile).notified["conv-a"]
    assert.equal(led.idle, true, "需人工介入投递后同样休眠")
    assert.equal(led.autoSteer, undefined, "结论送达即闭环：自动续跑计数清零")
  } finally {
    cleanup(t)
  }
})

test("B·宽限窗：steer 后侧边栏还没翻 running 时读到同形态文案，不误投「需人工介入」", async () => {
  const t = mkCtx({ status: FAILED_139_STATUS, info: FAILED_139_INFO }) // 默认宽限 90 秒
  try {
    await pollOnce(t.ctx)
    assert.equal(t.calls.steer.length, 1)
    // steer 刚发生、侧边栏延迟未翻 running、指纹未变：宽限窗内只等，不 steer 也不投告警。
    const r2 = await pollOnce(t.ctx)
    assert.equal(t.calls.steer.length, 1, "宽限窗内不再 steer")
    assert.equal(r2.steered, 0)
    assert.equal(t.inbox.list({ status: "pending" }).filter((e) => e.kind === "task.update").length, 0, "宽限窗内不投需人工介入")
    assert.equal(t.ctx.state.watchers.get("conv-a").lastPhase, "resume-wait")
    assert.ok(!new Book(t.ctx.cfg.stateFile).notified["conv-a"].idle, "宽限等待不落 idle：新指纹/running 来了要能立刻接住")
  } finally {
    cleanup(t)
  }
})

test("B·下一轮中断重新允许自动续跑：真实投递已清计数", async () => {
  let phase = "failed1"
  const t = mkCtx({
    status: () => (phase === "failed1" ? FAILED_139_STATUS : { ...FAILED_139_STATUS, chars: 999, head: "H9" }),
    info: () => FAILED_139_INFO,
    notify: { turnFailedResumeGraceSeconds: 0 },
  })
  try {
    await pollOnce(t.ctx) // 中断 → steer
    await pollOnce(t.ctx) // 续跑仍中断 → 需人工介入入箱
    await t.drain() // 送达（markNotified 清自动续跑计数 + 落 idle）
    assert.equal(t.calls.steer.length, 1)
    assert.equal(new Book(t.ctx.cfg.stateFile).notified["conv-a"].autoSteer, undefined)
    // 路由 steer 唤醒后会话又跑完一轮、又中断（新指纹）：新一轮允许再自动续跑一次。
    new Book(t.ctx.cfg.stateFile).clearIdle("conv-a")
    phase = "failed2"
    await pollOnce(t.ctx)
    assert.equal(t.calls.steer.length, 2, "新一轮中断重新允许自动续跑一次")
  } finally {
    cleanup(t)
  }
})

test("B·开关关闭（turnFailedAutoResume=false）：不 steer，中断形态直接投需人工介入", async () => {
  const t = mkCtx({ status: FAILED_139_STATUS, info: FAILED_139_INFO, notify: { turnFailedAutoResume: false } })
  try {
    await pollOnce(t.ctx)
    assert.equal(t.calls.steer.length, 0, "关闭后绝不自动续跑")
    await t.drain()
    assert.equal(t.calls.queued.length, 1)
    assert.match(t.calls.queued[0].text, /自动续跑未启用或失败，需人工介入/)
  } finally {
    cleanup(t)
  }
})

test("B·上限配置化：turnFailedAutoResumeMax=0 同关闭，=2 允许续跑两次", () => {
  assert.equal(turnFailedAutoResumeMax({ notify: { turnFailedAutoResumeMax: 2 } }), 2)
  assert.equal(turnFailedAutoResumeMax({ notify: { turnFailedAutoResume: false, turnFailedAutoResumeMax: 3 } }), 0)
  assert.equal(turnFailedAutoResumeMax({}), 1, "默认 1 次")
})

// ---- C·回投滞留 / 出生画面超时告警 ----

test("C·纯 sweep：入箱超时的结论告警路由一次，同事件不重复；新事件与关闭开关不告警", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-followups-sweep-"))
  let inbox
  try {
    const cfg = { stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0, notify: { deliveryAlert: true, deliveryAlertMinutes: 5 } }
    inbox = new InboxStore(new DatabaseSync(path.join(dir, "console.db")))
    const book = new Book(cfg.stateFile)
    const sixMinAgo = new Date(Date.now() - 6 * 60000)
    const fresh = inbox.enqueue({ kind: "task.update", text: "新结论", payload: { taskName: "编码-新", taskId: "conv-new", phase: "finished" } })
    const stale = inbox.enqueue({ kind: "task.update", text: "滞留结论", payload: { taskName: "编码-684", taskId: "conv-684", issueKey: "yyzl/win-ai-harness#719", phase: "finished" } }, sixMinAgo)
    const alerts = []
    const ctx = { cfg, inbox, book, log: () => {}, notifyRouter: async (text) => { alerts.push(text); return { ok: true } } }
    const r1 = await sweepDeliveryAlerts(ctx, {})
    assert.equal(r1.alerted, 1)
    assert.equal(alerts.length, 1)
    assert.match(alerts[0], /回投滞留告警/)
    assert.match(alerts[0], /编码-684/, "告警带会话名")
    assert.match(alerts[0], /yyzl\/win-ai-harness#719/)
    assert.match(alerts[0], /foreman sessions 查 replyTail 或用 foreman message 补交/)
    assert.ok(new Book(cfg.stateFile).deliveryAlerts[`inbox:${stale.id}`], "告警留去重标记")

    await sweepDeliveryAlerts(ctx, {})
    assert.equal(alerts.length, 1, "同一事件只告警一次")
    assert.equal(ctx.inbox.get(fresh.id)?.status, "pending", "新事件留在箱里等待正常投递，未被 sweep 动过")

    const r3 = await sweepDeliveryAlerts({ ...ctx, notifyRouter: alerts.push.bind(alerts), cfg: { ...cfg, notify: { deliveryAlert: false } } }, {})
    assert.equal(r3.skipped, "disabled", "开关关闭直接跳过")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("C·出生画面超时：unborn 挂起超 N 分钟告警路由；真作答离开 unborn 后可再次告警", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-followups-unborn-"))
  let inbox
  try {
    const cfg = { stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0, notify: { deliveryAlertMinutes: 5 } }
    inbox = new InboxStore(new DatabaseSync(path.join(dir, "console.db")))
    const book = new Book(cfg.stateFile)
    book.setWatch({ target: "conv-1030", name: "researcher-1030", issueKey: "demo/demo#1" })
    book.markTaskObserved("conv-1030", "unborn")
    // 回写 6 分钟前的时间戳（markTaskObserved 盖 now）。
    book.reload()
    book.notified["conv-1030"].observedAt = new Date(Date.now() - 6 * 60000).toISOString()
    book.save()
    const alerts = []
    const ctx = { cfg, inbox, book, log: () => {}, notifyRouter: async (text) => { alerts.push(text); return { ok: true } } }
    const watchers = [{ target: "conv-1030", name: "researcher-1030", issueKey: "demo/demo#1" }]
    const r1 = await sweepDeliveryAlerts(ctx, { watchers })
    assert.equal(r1.alerted, 1)
    assert.match(alerts[0], /假收工超时告警/)
    assert.match(alerts[0], /researcher-1030/)
    assert.match(alerts[0], /没有任何模型输出/)

    await sweepDeliveryAlerts(ctx, { watchers })
    assert.equal(alerts.length, 1, "同一段出生画面只告警一次")

    // 离开 unborn（真作答/重判）清标记：下次再出生画面还能再告警。
    book.markTaskObserved("conv-1030", "finished")
    assert.equal(new Book(cfg.stateFile).deliveryAlerts["unborn:conv-1030"], undefined, "标记已清")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("C·pollOnce 集成：滞留事件随轮询告警；没有 notifyRouter 通道时静默跳过不炸轮询", async () => {
  const t = mkCtx({ status: DONE_STATUS, info: DONE_INFO })
  try {
    const sixMinAgo = new Date(Date.now() - 6 * 60000)
    t.inbox.enqueue({ kind: "task.update", text: "早前结论", payload: { taskName: "编码-1123", taskId: "conv-old", phase: "finished" } }, sixMinAgo)
    const r = await pollOnce(t.ctx)
    assert.equal(t.calls.alerts.length, 1, "pollOnce 末尾 sweep 告警一次")
    assert.equal(r.deliveryAlerts, 1)
    // 再跑一轮：去重，不再告警；本轮正常结论照常入箱。
    await pollOnce(t.ctx)
    assert.equal(t.calls.alerts.length, 1)

    const t2 = mkCtx({ status: DONE_STATUS, info: DONE_INFO })
    delete t2.ctx.notifyRouter
    try {
      const r2 = await pollOnce(t2.ctx)
      assert.ok(r2.checked >= 1, "没有告警通道不炸轮询")
    } finally {
      cleanup(t2)
    }
  } finally {
    cleanup(t)
  }
})
