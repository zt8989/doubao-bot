import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { InboxStore } from "../src/core/inbox.mjs"
import { Book } from "../src/book.mjs"
import { enqueueTaskUpdate, deliverTaskUpdate, taskOwner } from "../src/taskevents.mjs"

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-task-events-"))
  const db = new DatabaseSync(path.join(dir, "console.db"))
  const cfg = { stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0, service: { http: { db: path.join(dir, "console.db") } } }
  const book = new Book(cfg.stateFile)
  const inbox = new InboxStore(db)
  return { dir, cfg, book, inbox, db }
}

test("task.update 入箱保留最终回复并按工单所属编排路由；Worker 送达后才休眠任务", async () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.setIssue("demo/demo#7", { state: "working", orchestrator: "conv-orch" })
    const watcher = { target: "conv-worker", name: "worker", issueKey: "demo/demo#7", repo: "demo/demo", number: 7 }
    const queued = []
    const ctx = { cfg, book, inbox, session: { queue: async (target, text) => queued.push({ target, text }) } }
    const enqueued = enqueueTaskUpdate(ctx, {
      watcher,
      phase: "finished",
      fingerprint: "abc123",
      finalText: "已修改并提交；npm test 通过。",
      observedAt: new Date("2026-11-19T01:00:00Z"),
    })
    assert.equal(enqueued.ok, true)
    assert.equal(enqueued.owner, "conv-orch")
    assert.equal(book.notified["conv-worker"], undefined, "仅入箱不能提前消费任务指纹")
    assert.equal(queued.length, 0, "Schedule/poll 不直接给 Agent 发消息")

    // task.update 现在带 1 分钟合并窗（available_at=now+60s）：claim 要越过投递点
    const [event] = inbox.claimBatch(new Date(Date.now() + 120000))
    assert.equal(event.kind, "task.update")
    assert.equal(event.payload.issueKey, "demo/demo#7")
    assert.equal(event.payload.finalText, "已修改并提交；npm test 通过。")
    assert.doesNotMatch(event.text, /自动 push|自动开 PR|<RESULT>/)
    await deliverTaskUpdate(ctx, event)
    inbox.complete(event.id)

    assert.equal(queued.length, 1)
    assert.equal(queued[0].target, "conv-orch")
    assert.doesNotMatch(queued[0].text, /不是业务结论/, "正文只放结论，不带指导性套话")
    assert.match(queued[0].text, /已修改并提交；npm test 通过。/)
    const after = new Book(cfg.stateFile).notified["conv-worker"]
    assert.equal(after.fingerprint, "abc123")
    assert.equal(after.idle, true)
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("同一任务 pending 更新合并为最新状态，不制造一串过时投递", () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.setIssue("demo/demo#7", { orchestrator: "conv-orch" })
    const watcher = { target: "conv-worker", name: "worker", issueKey: "demo/demo#7" }
    const ctx = { cfg, book, inbox }
    const running = enqueueTaskUpdate(ctx, { watcher, phase: "running", observedAt: new Date("2026-11-19T01:00:00Z") })
    assert.equal(running.reason, "running-not-notified", "running 只是会话状态，不入箱")
    const gone = enqueueTaskUpdate(ctx, { watcher, phase: "gone", observedAt: new Date("2026-11-19T01:00:30Z") })
    assert.equal(gone.reason, "gone-not-notified", "gone 多为正常归档，不入箱")
    assert.equal(inbox.list({ status: "pending" }).length, 0)
    enqueueTaskUpdate(ctx, { watcher, phase: "finished", fingerprint: "new-final", finalText: "最终结果", observedAt: new Date("2026-11-19T01:01:00Z") })
    const events = inbox.list({ status: "pending" })
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.phase, "finished")
    assert.equal(events[0].payload.finalText, "最终结果")
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("补派监听优先回 parent；完全无编排的旧任务回退router agent", () => {
  const { dir, book, inbox } = setup()
  try {
    book.record("worker", { parent: "conv-parent" })
    assert.deepEqual(taskOwner(book, { target: "w", name: "worker" }), { owner: "conv-parent", viaInspector: false })
    book.data.inspector = { convId: "conv-inspector" }
    assert.deepEqual(taskOwner(book, { target: "orphan", name: "orphan" }), { owner: "conv-inspector", viaInspector: true })
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("回退router agent投递失败必须抛错，不能消费任务更新", async () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.data.inspector = { convId: "conv-inspector", name: "inspector" }
    book.data.sessions = { inspector: { convId: "conv-inspector", name: "inspector", kind: "inspector" } }
    book.save()
    const event = {
      id: "task-orphan-finished",
      payload: {
        taskId: "orphan",
        taskName: "orphan",
        owner: "conv-inspector",
        viaInspector: true,
        phase: "finished",
        fingerprint: "final-1",
        finalText: "普通最终回复",
        observedAt: "2026-11-19T01:00:00.000Z",
      },
    }
    const ctx = {
      cfg,
      book,
      inbox,
      state: {},
      session: {
        queue: async () => { throw new Error("queue failed") },
        openNew: async () => { throw new Error("不应新建") },
      },
    }
    await assert.rejects(deliverTaskUpdate(ctx, event), /queue failed/)
    assert.equal(book.notified.orphan, undefined)
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("原编排不在侧边栏：task.update 兜底交 router agent，接收后才消费指纹", async () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.data.router = { convId: "conv-router", name: "router" }
    book.data.inspector = book.data.router
    book.record("router", { convId: "conv-router", name: "router", kind: "router" })
    book.save()
    const queued = []
    const ctx = {
      cfg,
      book,
      inbox,
      state: {},
      session: {
        queue: async (target, text) => {
          if (target === "conv-orch") throw new Error(`dws msg ${target} 失败：\n✗ 切换任务失败：侧边栏里没有任务 ${target}`)
          queued.push({ target, text })
        },
        openNew: async () => { throw new Error("已有 router，不应新建") },
      },
    }
    const event = {
      id: "task-fallback",
      text: "【Foreman · 工作会话状态变化】\n状态：finished\n归属 Agent：conv-orch\n\n普通最终回复",
      payload: {
        taskId: "conv-worker",
        taskName: "worker",
        owner: "conv-orch",
        phase: "finished",
        fingerprint: "final-fallback",
        finalText: "普通最终回复",
      },
    }
    const result = await deliverTaskUpdate(ctx, event)
    assert.equal(result.ok, true)
    assert.equal(result.fallback, true)
    assert.equal(result.originalTarget, "conv-orch")
    assert.equal(result.target, "conv-router")
    assert.equal(queued.length, 1)
    assert.equal(queued[0].target, "conv-router")
    assert.match(queued[0].text, /任务更新路由兜底/)
    assert.match(queued[0].text, /普通最终回复/)
    const after = new Book(cfg.stateFile).notified["conv-worker"]
    assert.equal(after.fingerprint, "final-fallback")
    assert.equal(after.idle, true)
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("zcode 账本里没有会话：同样兜底交 router，不再无限重试", async () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.data.router = { convId: "conv-router", name: "router" }
    book.data.inspector = book.data.router
    book.record("router", { convId: "conv-router", name: "router", kind: "router" })
    book.save()
    const queued = []
    const ctx = {
      cfg,
      book,
      inbox,
      state: {},
      session: {
        queue: async (target, text) => {
          if (target === "conv-orch") throw new Error(`zcode 账本里没有会话：${target}（可能从没派过，或账本被清了）`)
          queued.push({ target, text })
        },
        openNew: async () => { throw new Error("已有 router，不应新建") },
      },
    }
    const event = {
      id: "task-fallback-zcode",
      text: "【Foreman · 工作会话状态变化】\n状态：finished\n归属 Agent：conv-orch\n\n旧载体最终回复",
      payload: {
        taskId: "conv-worker",
        taskName: "worker",
        owner: "conv-orch",
        phase: "finished",
        fingerprint: "final-zcode-gone",
        finalText: "旧载体最终回复",
      },
    }
    const result = await deliverTaskUpdate(ctx, event)
    assert.equal(result.ok, true)
    assert.equal(result.fallback, true)
    assert.equal(result.target, "conv-router")
    assert.match(queued[0].text, /任务更新路由兜底/)
    assert.match(queued[0].text, /旧载体最终回复/)
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("其他 queue 异常不兜底路由，保留原错误并重试", async () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.data.router = { convId: "conv-router", name: "router" }
    book.save()
    let calls = 0
    const ctx = {
      cfg,
      book,
      inbox,
      state: {},
      session: {
        queue: async () => { calls++; throw new Error("temporary queue failure") },
        openNew: async () => { throw new Error("不应新建") },
      },
    }
    const event = {
      id: "task-retry",
      text: "任务更新",
      payload: { taskId: "conv-worker", owner: "conv-orch", phase: "finished", fingerprint: "final-retry" },
    }
    await assert.rejects(deliverTaskUpdate(ctx, event), /temporary queue failure/)
    assert.equal(calls, 1)
    assert.equal(book.notified["conv-worker"], undefined)
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


test("task.update 1 分钟合并同组分批：append 累积 + deliverTaskUpdate 逐条记账免重", async () => {
  const { dir, cfg, book, inbox } = setup()
  try {
    book.setIssue("demo/demo#7", { state: "working", orchestrator: "conv-orch" })
    const watcherA = { target: "conv-a", name: "coder-a", issueKey: "demo/demo#7", repo: "demo/demo", number: 7 }
    const watcherB = { target: "conv-b", name: "coder-b", issueKey: null, notifyTo: "conv-orch" }
    const ctx = { cfg, book, inbox, state: {} }
    const t = new Date()

    // 会话 A 的结论（轮询口径，指纹与轮询同源）
    const a = await import("../src/service.mjs")
    enqueueTaskUpdate(ctx, { watcher: watcherA, phase: "finished", fingerprint: "fp-a", finalText: "A 的结论", observedAt: t })
    // 会话 B 的结论（1 分钟窗内到达：append 进同一条批量事件）
    enqueueTaskUpdate(ctx, { watcher: watcherB, phase: "finished", fingerprint: "fp-b", finalText: "B 的结论", observedAt: new Date(t.getTime() + 5000) })

    const pending = inbox.list({ status: "pending" }).filter((e) => e.kind === "task.update")
    assert.equal(pending.length, 1, "同窗的两条结论合并成一条批量事件")
    assert.match(pending[0].text, /A 的结论/)
    assert.match(pending[0].text, /B 的结论/)
    assert.equal(pending[0].payload.owner, "conv-orch")
    assert.equal(pending[0].payload.reported.length, 2, "reported 逐条记账")
    assert.equal(pending[0].payload.reported[0].fingerprint, "fp-a")
    assert.ok(new Date(pending[0].availableAt) >= t, "batchMs=0 时 available_at=入箱时点（测试口径）")

    // 投递后：两个会话都按各自指纹落 notified（免重），漏一条就会重复投递
    const queued = []
    const ctx2 = { cfg, book: new Book(cfg.stateFile), inbox,
      session: { queue: async (target, text) => queued.push({ target, text }) }, state: {} }
    const [event] = inbox.claimBatch(new Date(Date.now() + 120000))
    await deliverTaskUpdate(ctx2, event)
    inbox.complete(event.id)
    const notified = new Book(cfg.stateFile).notified
    assert.equal(notified["conv-a"].fingerprint, "fp-a")
    assert.equal(notified["conv-b"].fingerprint, "fp-b")
    assert.equal(queued.length, 1)
    assert.match(queued[0].text, /A 的结论/)
    assert.match(queued[0].text, /B 的结论/)
  } finally {
    inbox.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})