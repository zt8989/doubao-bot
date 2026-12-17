// 轮询不再把窗口拽到被监听会话：还在跑的会话只读侧边栏，不逐条 dws status（status 内部要 goto）。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pollOnce, handleWatchExit, watchTargetsForPane } from "../src/service.mjs"
import { Book } from "../src/book.mjs"
import { InboxStore, AgentWorker } from "../src/core/inbox.mjs"
import { deliverTaskUpdate, enqueueWatchExit, deliverWatchExit } from "../src/taskevents.mjs"

function mkCtx({ runningMap, status, notify }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-poll-sidebar-"))
  const cfg = {
    stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0,
    notify: { enabled: true, session: "boss", events: ["done"] },
    deliver: { mode: "existing" },
  }
  const book = new Book(cfg.stateFile)
  book.setWatch({ target: "conv-a", name: "w", issueKey: "demo/demo#1", repo: "demo/demo", number: 1, notifyTo: "boss" })
  // 收工前置校验（工单 #10）要求该单已有 PR 才算交付完整：这批用例考的是轮询与投递机制，
  // 给账本播一条 PR 让「收工」按原语义走；缺 PR 的降级行为单独有专测。
  book.setIssue("demo/demo#1", { state: "pr-open", prs: [{ repo: "demo/demo", pr: 12, prUrl: "" }] })
  const calls = { status: 0, info: 0, notified: [], queued: [] }
  const inbox = new InboxStore(new DatabaseSync(path.join(dir, "console.db")))
  const ctx = {
    cfg,
    inbox,
    book,
    state: { polling: false, watchers: new Map(), dwsErrors: 0, notifiedCount: 0 },
    log: () => {},
    gitea: {},
    session: {
      runningMap,
      status: async (...a) => { calls.status++; return status(...a) },
      info: async () => { calls.info++; return { lastReply: "做完了，已提交并通过测试。" } },
      queue: async (target, text) => { calls.queued.push({ target, text }) },
      notify: async (target, text) => { calls.notified.push({ target, text }); return notify?.(target, text) },
    },
  }
  const worker = new AgentWorker({ store: inbox, retryMs: 0, handlers: {
    "task.update": async (batch) => {
      for (const event of batch) await deliverTaskUpdate(ctx, event)
    },
    "watch.exit": async (batch) => {
      for (const event of batch) await deliverWatchExit(ctx, event)
    },
  } })
  return { ctx, calls, dir, inbox, drain: () => worker.runOnce() }
}

test("侧边栏显示还在跑：不调用 dws.status，也不投递 running 状态", async () => {
  const { ctx, calls, dir, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running: true, title: "w" } }),
    status: async () => { throw new Error("在跑的会话不该去读 status") },
  })
  try {
    const r = await pollOnce(ctx)
    assert.equal(r.checked, 1)
    assert.equal(r.notified, 0)
    assert.equal(ctx.state.lastPollResult, "检查 1 · 收工 0 · 通知 0 · 续跑 0")
    assert.equal(calls.status, 0)
    assert.equal(calls.info, 0)
    assert.equal(calls.notified.length, 0)
    assert.equal(ctx.state.watchers.get("conv-a").lastPhase, "running")
    assert.equal(new Book(ctx.cfg.stateFile).notified["conv-a"]?.observedPhase, "running", "本地账本记下 running")
    assert.equal(inbox.list({ status: "pending" }).length, 0, "running 不入箱、不投递编排")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("侧边栏显示没在跑：最终回复先入 Inbox，Worker 才 queue 并消费指纹", async () => {
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running: false, title: "w" } }),
    status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
  })
  try {
    const r = await pollOnce(ctx)
    assert.equal(calls.status, 1)
    assert.equal(r.notified, 0)
    assert.equal(calls.notified.length, 0, "poll 不直接发消息")
    assert.equal(calls.queued.length, 0)
    await drain()
    assert.equal(calls.queued.length, 1)
    assert.equal(calls.queued[0].target, "boss")
    assert.match(new Book(ctx.cfg.stateFile).notified["conv-a"].fingerprint, /^[0-9a-f]{12}$/)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("侧边栏读不到：首个最终回复由 Worker 消费，之后同一会话进入 idle，不重复 status", async () => {
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => { throw new Error("list 失败") },
    status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
  })
  try {
    const r = await pollOnce(ctx)
    assert.equal(calls.status, 1)
    assert.equal(r.notified, 0)
    assert.equal(calls.notified.length, 0)
    await drain()
    assert.ok(new Book(ctx.cfg.stateFile).notified["conv-a"])
    await pollOnce(ctx)
    assert.equal(calls.status, 1, "RESULT 已消费且没有 running 信号，不应再读 status")
    assert.equal(calls.info, 1, "RESULT 已消费，也不应再读 info")
    assert.equal(ctx.state.watchers.get("conv-a").lastPhase, "idle")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("收工那一轮处理完就落 idle，下一轮不再读 status", async () => {
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running: false, title: "w" } }),
    status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
  })
  try {
    await pollOnce(ctx)
    await drain()
    assert.equal(calls.status, 1)
    assert.equal(new Book(ctx.cfg.stateFile).notified["conv-a"].idle, true)
    const r2 = await pollOnce(ctx)
    assert.equal(r2.checked, 1)
    assert.equal(calls.status, 1, "第二轮到 idle 了，不该再读 status")
    assert.equal(calls.info, 1, "也不该再读 info")
    assert.equal(ctx.state.watchers.get("conv-a").lastPhase, "idle")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("续跑后先读到旧完成指纹：不重新 idle，新结果仍会被消费", async () => {
  const oldStatus = { streaming: false, finished: true, chars: 500, head: "H1", tail: "T1", status: "ok" }
  const newStatus = { streaming: false, finished: true, chars: 900, head: "H2", tail: "T2", status: "ok" }
  let currentStatus = oldStatus
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running: false, title: "w" } }),
    status: async () => currentStatus,
    notify: async () => ({ ok: true }),
  })
  try {
    await pollOnce(ctx)
    await drain()
    const first = new Book(ctx.cfg.stateFile).notified["conv-a"]
    assert.equal(first.idle, true)
    assert.equal(calls.info, 1)

    // resumeWorker 先 clearIdle，再 steer；侧边栏来不及报 running 时，status 仍可能还是上一轮。
    new Book(ctx.cfg.stateFile).clearIdle("conv-a")
    await pollOnce(ctx)
    const waiting = new Book(ctx.cfg.stateFile).notified["conv-a"]
    assert.equal(waiting.idle, false, "唤醒后的旧指纹只是残留状态，不能把监听重新休眠")
    assert.equal(calls.info, 1, "旧指纹不重复消费")

    currentStatus = newStatus
    await pollOnce(ctx)
    await drain()
    const finished = new Book(ctx.cfg.stateFile).notified["conv-a"]
    assert.equal(calls.info, 2, "续跑后的新指纹必须继续回收")
    assert.notEqual(finished.fingerprint, first.fingerprint)
    assert.equal(finished.idle, true)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("侧边栏又报 running：清掉 idle，收工后再判一轮并再通知", async () => {
  let running = true
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running, title: "w" } }),
    status: async () => ({ streaming: false, finished: true, chars: 900, head: "H2", tail: "T2", status: "ok" }),
  })
  try {
    new Book(ctx.cfg.stateFile).markIdle("conv-a")
    await pollOnce(ctx) // 在跑：只记一笔，不读 status
    assert.equal(calls.status, 0)
    assert.equal(new Book(ctx.cfg.stateFile).notified["conv-a"].idle, false)
    running = false
    const r2 = await pollOnce(ctx) // 收工：入箱后由 Worker 消费新指纹
    await drain()
    assert.equal(calls.status, 1)
    assert.equal(r2.notified, 0)
    assert.equal(calls.notified.length, 0, "不发任何消息")
    assert.match(new Book(ctx.cfg.stateFile).notified["conv-a"].fingerprint, /^[0-9a-f]{12}$/)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("侧边栏里没有这条、但上次已通知过：不读 status，推退出事件并摘监听", async () => {
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-b": { running: false, title: "别的会话" } }),
    status: async () => { throw new Error("不在侧边栏收工过的会话不该再读 status") },
  })
  try {
    new Book(ctx.cfg.stateFile).markNotified("conv-a", "fp123", { phase: "finished", chars: 500 })
    await pollOnce(ctx)
    assert.equal(calls.status, 0)
    assert.equal(ctx.state.watchers.has("conv-a"), false, "监听行已摘除")
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 0, "book.watch 里的监听行已摘除")
    await drain()
    assert.equal(calls.queued.length, 1, "watch.exit 已投给 notifyTo")
    assert.equal(calls.queued[0].target, "boss")
    assert.match(calls.queued[0].text, /会话进程退出/)
    assert.match(calls.queued[0].text, /conv-a/)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("侧边栏里没有这条、也从没通知过：推退出事件（进程没了就是要让编排知道），不读 status", async () => {
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-b": { running: false, title: "别的会话" } }),
    status: async () => { throw new Error("不在侧边栏的会话不该读 status") },
  })
  try {
    await pollOnce(ctx)
    assert.equal(calls.status, 0)
    assert.equal(new Book(ctx.cfg.stateFile).notified["conv-a"].gone, true)
    assert.equal(ctx.state.watchers.has("conv-a"), false, "监听行已摘除")
    const exits = inbox.list({ status: "pending" }).filter((e) => e.kind === "watch.exit")
    assert.equal(exits.length, 1, "恰好一条退出事件")
    assert.equal(exits[0].payload.taskId, "conv-a")
    assert.equal(exits[0].payload.owner, "boss", "notifyTo 同源收工回投")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("退出事件幂等：摘行后持续 gone 不再产生事件；同 target 重复入箱被永久去重挡下", async () => {
  const { ctx, calls, dir, inbox } = mkCtx({
    runningMap: async () => ({ "conv-b": { running: false, title: "别的会话" } }),
    status: async () => { throw new Error("不在侧边栏的会话不该读 status") },
  })
  try {
    await pollOnce(ctx)
    assert.equal(inbox.list({}).filter((e) => e.kind === "watch.exit").length, 1)
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 0)

    const r2 = await pollOnce(ctx)
    assert.equal(r2.checked, 0, "监听行已摘除，后续轮次不再检查它")
    assert.equal(inbox.list({}).filter((e) => e.kind === "watch.exit").length, 1, "不重复推事件")

    const again = enqueueWatchExit(ctx, { watcher: { target: "conv-a", name: "w", notifyTo: "boss" }, reason: "session-gone" })
    assert.equal(again.status, "dropped", "forever 去重：同 target 的退出事件跨重启只推一次")
    assert.equal(again.duplicateOf > 0, true)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("存量 gone（部署前已标记）：静默摘行，不补推退出事件", async () => {
  const { ctx, calls, dir, inbox } = mkCtx({
    runningMap: async () => ({ "conv-b": { running: false, title: "别的会话" } }),
    status: async () => { throw new Error("不在侧边栏的会话不该读 status") },
  })
  try {
    new Book(ctx.cfg.stateFile).markGone("conv-a") // 部署前遗留的 gone 标记
    await pollOnce(ctx)
    assert.equal(ctx.state.watchers.has("conv-a"), false, "存量 gone 静默摘行")
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 0)
    assert.equal(inbox.list({}).filter((e) => e.kind === "watch.exit").length, 0, "不补推事件")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("退出事件入箱失败：保留监听行下一轮重试（先入箱后删行）", async () => {
  const { ctx, calls, dir, inbox } = mkCtx({
    runningMap: async () => ({ "conv-b": { running: false, title: "别的会话" } }),
    status: async () => { throw new Error("不在侧边栏的会话不该读 status") },
  })
  try {
    const orig = ctx.inbox.enqueue.bind(ctx.inbox)
    let failed = false
    ctx.inbox.enqueue = (...args) => {
      if (args[0]?.kind === "watch.exit" && !failed) {
        failed = true
        throw new Error("db busy")
      }
      return orig(...args)
    }
    await pollOnce(ctx)
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 1, "入箱失败不摘行")
    assert.equal(ctx.state.watchers.has("conv-a"), true)
    assert.equal(ctx.state.watchers.get("conv-a").lastPhase, "gone")

    await pollOnce(ctx) // 上一轮已记 gone → 存量口径静默摘行，不再重试事件
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 0, "下一轮静默摘行，监听列表收敛")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("空闲保管中的 watcher：TUI 进程已不在 → 推退出事件并摘行", async () => {
  let live = new Set(["pane-a"])
  const { ctx, calls, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running: false, title: "w" } }),
    status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
  })
  try {
    ctx.session.livePaneIds = async () => new Set(live)
    ctx.session.driver = { ledger: { resolve: (t) => (t === "conv-a" ? { key: "conv-a", paneId: "pane-a" } : null) } }
    new Book(ctx.cfg.stateFile).markIdle("conv-a")
    await pollOnce(ctx)
    assert.equal(ctx.state.watchers.get("conv-a").lastPhase, "idle", "TUI 还在：照旧空闲保管")

    live = new Set() // TUI 进程没了（外部退出/被杀）
    await pollOnce(ctx)
    assert.equal(ctx.state.watchers.has("conv-a"), false, "退出处理已把监听从内存摘除")
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 0, "监听行已摘除")
    const exits = inbox.list({}).filter((e) => e.kind === "watch.exit")
    assert.equal(exits.length, 1)
    assert.equal(exits[0].payload.reason, "tui-exited")

    await drain()
    assert.equal(calls.queued.length, 1, "退出事件由 Worker 投给 notifyTo")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("watch.exit 即时回调摘条目与轮询竞态：本轮跳过不崩，下一轮清单不再含它", async () => {
  // 事故复刻（agent_inbox #1861，2026-12-17 08:19）：pollOnce 循环在 await 间隙，
  // pane 退出即时回调 handleWatchExit 摘掉还没轮到的监听条目 → 循环里
  // state.watchers.get 取到 undefined，rec.lastPhase 写点崩掉整轮轮询。
  const { ctx, calls, dir, inbox } = mkCtx({
    runningMap: async () => ({
      "conv-a": { running: false, title: "正常收工中" },
      "conv-b": { running: true, title: "被空闲退出的" },
    }),
    status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
  })
  try {
    new Book(ctx.cfg.stateFile).setWatch({ target: "conv-b", name: "w2", issueKey: "demo/demo#1", repo: "demo/demo", number: 1, notifyTo: "boss" })
    // conv-a 的 status 读取模拟 await 间隙：此刻外部即时回调摘走 conv-b（循环还没轮到它）
    const origStatus = ctx.session.status
    ctx.session.status = async (...a) => {
      const out = handleWatchExit(ctx, "conv-b", { reason: "idle-exit" })
      assert.equal(out.ok, true, "即时回调摘条目成功（先入箱后删行）")
      return origStatus(...a)
    }
    const r = await pollOnce(ctx) // 修复前：这里抛 TypeError（rec undefined）
    assert.equal(r.checked, 2, "被摘条目本轮检查过但跳过，计入 checked")
    assert.equal(r.settled, 1, "conv-a 的收工处理不受影响")

    const exits = inbox.list({}).filter((e) => e.kind === "watch.exit")
    assert.equal(exits.length, 1, "退出事件已由即时回调入箱")
    assert.equal(exits[0].payload.taskId, "conv-b")

    const r2 = await pollOnce(ctx) // 下一轮清单重建
    assert.equal(r2.checked, 1, "下一轮不再检查已摘 target")
    assert.equal(ctx.state.watchers.has("conv-b"), false, "重建后的内存清单不含已摘条目")
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 1, "book.watch 只剩 conv-a")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("watchTargetsForPane：paneId 换算回派单句柄（伪 id/convId/sessionId 别名全收）", () => {
  const ledger = { data: { sessions: {
    s1: { key: "zcode-w-1", convId: "zcode-w-1", sessionId: "sess_aa", paneId: "pane-9" },
    s2: { key: "zcode-other", convId: "pane-8", sessionId: "", paneId: "pane-8" },
  } } }
  const got = [...watchTargetsForPane(ledger, "pane-9")]
  assert.deepEqual(got.sort(), ["sess_aa", "zcode-w-1"])
  assert.equal(watchTargetsForPane(ledger, "pane-404").size, 0)
  assert.equal(watchTargetsForPane(ledger, "").size, 0)
})

test("deliverWatchExit：queue 给归属 Agent；缺归属/投给自己要拒绝", async () => {
  const queued = []
  const ctx = {
    log: () => {},
    session: {
      queue: async (target, text) => { queued.push({ target, text }) },
    },
  }
  await deliverWatchExit(ctx, {
    text: "【Foreman · 会话进程退出】\n任务：w（conv-worker）",
    payload: { taskId: "conv-worker", owner: "conv-orch", notifyTo: "" },
  })
  assert.equal(queued.length, 1)
  assert.equal(queued[0].target, "conv-orch", "投给归属 Agent")

  await assert.rejects(
    () => deliverWatchExit(ctx, { text: "x", payload: { taskId: "conv-worker", owner: "conv-worker" } }),
    /不能投递给被监听任务自己/,
  )
  await assert.rejects(() => deliverWatchExit(ctx, { text: "x", payload: { taskId: "t", owner: "" } }), /缺少归属 Agent/)
})

test("gone 即摘行：之后会话又出现在侧边栏也不复活监听（续说走 CLI 同步拿回复）", async () => {
  let present = false
  const { ctx, calls, dir, inbox } = mkCtx({
    runningMap: async () => (present ? { "conv-a": { running: false, title: "w" } } : { "conv-b": { running: false, title: "别的会话" } }),
    status: async () => ({ streaming: false, finished: true, chars: 700, head: "H", tail: "T", status: "ok" }),
  })
  try {
    await pollOnce(ctx)
    assert.equal(calls.status, 0)
    assert.equal(new Book(ctx.cfg.stateFile).notified["conv-a"].gone, true)
    assert.equal(new Book(ctx.cfg.stateFile).watch.length, 0, "退出即摘行")
    present = true
    const r2 = await pollOnce(ctx)
    assert.equal(r2.checked, 0, "监听已摘除，会话回来也不再被轮询")
    assert.equal(calls.status, 0)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("普通最终回复：只入 Inbox，由 Worker 投给编排，不拼整段对话、不判失败", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-poll-final-reply-"))
  let inbox
  try {
    const cfg = {
      stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0,
      notify: { enabled: true, session: "boss", events: ["done", "failed"] },
      deliver: { mode: "existing" },
      sessionFlow: { enabled: true },
    }
    const book = new Book(cfg.stateFile)
    book.setWatch({ target: "conv-worker", name: "w", issueKey: "demo/demo#1", repo: "demo/demo", number: 1, notifyTo: "boss" })
    book.setIssue("demo/demo#1", { state: "working", title: "统一路由", orchestrator: "conv-orch", prs: [{ repo: "demo/demo", pr: 12, prUrl: "" }] })
    const queued = []
    inbox = new InboxStore(new DatabaseSync(path.join(dir, "console.db")))
    const ctx = {
      cfg, inbox, book,
      state: { polling: false, watchers: new Map(), dwsErrors: 0, notifiedCount: 0 },
      log: () => {},
      gitea: {},
      engine: { lifecycle: { emit: async () => {} }, emit: async () => {} },
      session: {
        runningMap: async () => ({ "conv-worker": { running: false, title: "w" } }),
        status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
        info: async () => ({
          lastReply: "已补齐回归测试并提交。",
          messages: [{ role: "assistant", text: "不应把整段历史塞进通知。" }],
        }),
        queue: async (target, text) => { queued.push({ target, text }) },
      },
    }
    const worker = new AgentWorker({ store: inbox, retryMs: 0, handlers: { "task.update": async (batch) => {
      for (const event of batch) await deliverTaskUpdate(ctx, event)
    } } })

    await pollOnce(ctx)
    assert.equal(queued.length, 0, "poll 只入箱，不直接投递")
    assert.equal(new Book(cfg.stateFile).notified["conv-worker"], undefined)
    await worker.runOnce()
    assert.equal(queued.length, 1)
    assert.equal(queued[0].target, "conv-orch")
    assert.match(queued[0].text, /已补齐回归测试并提交。/)
    assert.doesNotMatch(queued[0].text, /不应把整段历史塞进通知/)
    assert.equal(new Book(cfg.stateFile).issue("demo/demo#1").state, "working", "业务状态只由编排判断")
    assert.equal(new Book(cfg.stateFile).notified["conv-worker"].idle, true)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("Worker queue 失败：事件留在 Inbox，任务不 idle；重试成功后才消费", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-poll-queue-retry-"))
  let inbox
  try {
    const cfg = {
      stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0,
      notify: { enabled: true, session: "auto", maxAttempts: 2, events: ["done", "failed"] },
      deliver: { mode: "existing" },
      sessionFlow: { enabled: true },
    }
    const book = new Book(cfg.stateFile)
    book.setWatch({ target: "conv-worker", name: "w", issueKey: "demo/demo#1", repo: "demo/demo", number: 1 })
    book.setIssue("demo/demo#1", { state: "working", title: "测试单", orchestrator: "conv-orch" })
    let fail = true
    const queued = []
    inbox = new InboxStore(new DatabaseSync(path.join(dir, "console.db")))
    const ctx = {
      cfg, inbox, book,
      state: { polling: false, watchers: new Map(), dwsErrors: 0, notifiedCount: 0 },
      log: () => {},
      gitea: {},
      engine: { lifecycle: { emit: async () => {} }, emit: async () => {} },
      session: {
        runningMap: async () => ({ "conv-worker": { running: false, title: "w" } }),
        status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
        info: async () => ({ lastReply: "改完了，已 commit。" }),
        queue: async (target, text) => {
          if (fail) { fail = false; throw new Error("queue failed") }
          queued.push({ target, text })
        },
      },
    }
    const worker = new AgentWorker({ store: inbox, retryMs: 0, handlers: { "task.update": async (batch) => {
      for (const event of batch) await deliverTaskUpdate(ctx, event)
    } } })

    const r1 = await pollOnce(ctx)
    assert.equal(r1.enqueued, 1)
    await worker.runOnce()
    assert.equal(new Book(cfg.stateFile).notified["conv-worker"], undefined, "投递失败不能 idle 或消费指纹")
    assert.equal(inbox.list("pending").filter((event) => event.kind === "task.update").length, 1)

    const r2 = await pollOnce(ctx)
    assert.equal(r2.enqueued, 0, "同一任务已有 pending 事件，不重复制造")
    await worker.runOnce()
    assert.equal(queued.length, 1)
    assert.equal(queued[0].target, "conv-orch")
    assert.equal(new Book(cfg.stateFile).notified["conv-worker"].idle, true, "送达后才落 idle")
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 收工前置校验（工单 #10）：缺 PR 不许静默收工 ----

test("结论真值走会话库：finalReply 优先于载体 lastReply；没有该能力的载体照旧", async () => {
  const { ctx, dir, drain, inbox } = mkCtx({
    runningMap: async () => ({ "conv-a": { running: false, title: "w" } }),
    status: async () => ({ streaming: false, finished: true, chars: 500, head: "H", tail: "T", status: "ok" }),
  })
  try {
    ctx.session.finalReply = async () => "库里的结论原文。"
    await pollOnce(ctx)
    const pending = inbox.list({ status: "pending" })
    assert.equal(pending.length, 1)
    assert.match(pending[0].text, /库里的结论原文。/, "db 读到就用 db 的")
    assert.doesNotMatch(pending[0].text, /做完了，已提交并通过测试。/, "载体 lastReply 陈旧时不采用")
    await drain()
    assert.equal(new Book(ctx.cfg.stateFile).notified["conv-a"]?.idle, true)
  } finally {
    inbox.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

