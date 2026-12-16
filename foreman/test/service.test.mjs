import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  encodeFrame,
  decodeFrame,
  MAX_FRAME_BYTES,
  fingerprintOf,
  phaseOf,
  judgePoll,
  watchersFor,
  handleRequest,
} from "../src/service.mjs"
import { parseArgs, sleep } from "../src/util.mjs"
import { Book } from "../src/book.mjs"

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foreman-svc-"))
}

function mkCfg(dir, over = {}) {
  return {
    stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0,
    agent: "dws",
    pollSeconds: 20,
    notify: { enabled: true, session: "auto", events: ["done", "needs-human", "blocked", "failed"] },
    service: {
      http: { port: 0, portFile: path.join(dir, "service.port"), db: path.join(dir, "console.db") },
      pidFile: path.join(dir, "foreman.pid"),
      logFile: path.join(dir, "service.log"),
    },
    ...over,
  }
}

function mkCtx(cfg, extra = {}) {
  return {
    cfg,
    state: {
      pid: 12345,
      version: "0.1.0",
      startedAt: new Date(Date.now() - 1000).toISOString(),
      pollSeconds: cfg.pollSeconds,
      watchers: new Map(extra.watchers ?? []),
      lastPollAt: null,
      pollCount: 0,
      notifiedCount: 0,
      dwsErrors: 0,
    },
    dws: extra.dws ?? {},
    log: () => {},
    poll: extra.poll ?? (async () => ({ checked: 0, settled: 0, notified: 0 })),
    close: async () => {},
  }
}

// ---- 帧编解码 ----

test("encodeFrame/decodeFrame 中文与嵌套对象往返", () => {
  const obj = { id: "a", cmd: "ping", data: { 中文: "你好", list: [1, 2, { x: true }] } }
  const line = encodeFrame(obj)
  assert.ok(line.endsWith("\n"))
  assert.deepEqual(decodeFrame(line.trim()), obj)
})

test("decodeFrame 空行抛错", () => {
  assert.throws(() => decodeFrame(""), /空帧/)
  assert.throws(() => decodeFrame("   \n  "), /空帧/)
})

test("decodeFrame 非法 JSON 抛错并带截断原文", () => {
  const junk = "{not json" + "x".repeat(300)
  assert.throws(() => decodeFrame(junk), /坏 JSON/)
})

test("MAX_FRAME_BYTES = 1MiB", () => {
  assert.equal(MAX_FRAME_BYTES, 1 << 20)
})

// ---- phaseOf / fingerprintOf / judgePoll ----

test("phaseOf：streaming/finished/settled/pending/unknown 五态", () => {
  assert.equal(phaseOf({ streaming: true, finished: false, chars: 100, status: "" }), "running")
  assert.equal(phaseOf({ streaming: false, finished: true, chars: 100, status: "ok" }), "finished")
  assert.equal(phaseOf({ streaming: false, finished: false, chars: 500, status: "ended" }), "settled")
  assert.equal(phaseOf({ streaming: false, finished: false, chars: 0, status: "" }), "pending")
  assert.equal(phaseOf({}), "pending")
  assert.equal(phaseOf(null), "unknown")
  assert.equal(phaseOf(undefined), "unknown")
})

test("fingerprintOf：不同内容不同指纹；缺字段按空串", () => {
  const a = fingerprintOf({ chars: 100, head: "hello", tail: "world" })
  const b = fingerprintOf({ chars: 100, head: "hello", tail: "world" })
  const c = fingerprintOf({ chars: 101, head: "hello", tail: "world" })
  const d = fingerprintOf({})
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.match(a, /^[0-9a-f]{12}$/)
  assert.match(d, /^[0-9a-f]{12}$/)
})

test("judgePoll：running 不发；finished+新指纹发；同指纹不发；还没开始不动", () => {
  const running = { streaming: true, finished: false, chars: 10, status: "go" }
  assert.equal(judgePoll({}, running).shouldNotify, false)

  const fin = { streaming: false, finished: true, chars: 200, head: "H", tail: "T" }
  const r1 = judgePoll({}, fin)
  assert.equal(r1.phase, "finished")
  assert.equal(r1.shouldNotify, true)

  const r2 = judgePoll({ fingerprint: r1.fingerprint }, fin)
  assert.equal(r2.shouldNotify, false)

  const pending = { streaming: false, finished: false, chars: 0, status: "" }
  assert.equal(judgePoll({}, pending).shouldNotify, false)
  assert.equal(judgePoll({}, pending).phase, "pending")
})

// ---- watchersFor ----

test("watchersFor：显式优先；sessions 里 notify!==false 且有 convId 纳入", () => {
  const dir = tmpDir()
  try {
    const book = new Book(path.join(dir, "state.json"))
    book.setWatch({ target: "conv-A", name: "watcher-A", issueKey: "r#1", repo: "r", number: 1, notifyTo: "boss" })
    book.record("session-x", { convId: "conv-B", issue: 2 })
    book.record("session-y", { convId: "conv-C", issue: 3, notify: false })
    book.record("session-z", { issue: 4 }) // 没 convId
    const list = watchersFor(book, {})
    const targets = list.map((w) => w.target)
    assert.ok(targets.includes("conv-A"))
    assert.ok(targets.includes("conv-B"))
    assert.ok(!targets.includes("conv-C"))
    assert.ok(!targets.includes("conv-Z"))
    const a = list.find((w) => w.target === "conv-A")
    assert.equal(a.source, "watch")
    assert.equal(a.notifyTo, "boss")
    const b = list.find((w) => w.target === "conv-B")
    assert.equal(b.source, "session")
    assert.equal(b.number, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---- notifyDecision ----

test("handleRequest：ping/status/unknown_cmd/bad_request", async () => {
  const dir = tmpDir()
  try {
    const cfg = mkCfg(dir)
    const ctx = mkCtx(cfg)

    let r = await handleRequest(ctx, { id: "1", cmd: "ping" })
    assert.equal(r.ok, true)
    assert.equal(r.pid, process.pid)
    assert.equal(r.watchers, 0)

    r = await handleRequest(ctx, { id: "2", cmd: "status" })
    assert.equal(r.ok, true)
    assert.equal(r.pollCount, 0)

    r = await handleRequest(ctx, { id: "3", cmd: "nope" })
    assert.equal(r.ok, false)
    assert.equal(r.error, "unknown_cmd")

    r = await handleRequest(ctx, { id: "4", cmd: "watch add" })
    assert.equal(r.ok, false)
    assert.equal(r.error, "bad_request")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("handleRequest：Inbox 可观测，Worker 可手动消费一轮", async () => {
  const dir = tmpDir()
  try {
    let runs = 0
    const ctx = {
      ...mkCtx(mkCfg(dir)),
      inbox: {
        list: ({ limit }) => [{ id: limit, kind: "inspector", status: "pending" }],
        count: () => 1,
        schedules: () => [{ id: "inspector", nextAt: "next" }],
        counts: () => ({ pending: 1 }),
      },
      inboxWorker: { runOnce: async () => ({ ok: true, claimed: 2, completed: ++runs }) },
    }
    const listed = await handleRequest(ctx, { id: "inbox", cmd: "inbox list", limit: 7 })
    assert.equal(listed.ok, true)
    assert.equal(listed.events[0].id, 7)
    assert.deepEqual(listed.counts, { pending: 1 })
    const ran = await handleRequest(ctx, { id: "worker", cmd: "worker run" })
    assert.equal(ran.ok, true)
    assert.equal(ran.completed, 1)
    assert.equal(runs, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("handleRequest：统一 send 入 Outbox，outbox list/run 使用服务内同一实例", async () => {
  const dir = tmpDir()
  try {
    const enqueued = []
    let runs = 0
    const outbox = {
      enqueue(event) { enqueued.push(event); return { id: "out-1", status: "pending", ...event } },
      list({ limit, status, channel }) { return [{ id: "out-1", limit, status, channel }] },
      count() { return 1 },
      counts() { return { pending: enqueued.length, sent: runs } },
    }
    const ctx = {
      ...mkCtx(mkCfg(dir)),
      outbox,
      outboxDispatcher: { runOnce: async () => ({ ok: true, claimed: 1, completed: ++runs }) },
    }
    const sent = await handleRequest(ctx, { id: "send", cmd: "send", type: "lark", chatId: "oc_demo", text: "hello", dedupeKey: "notice-1" })
    assert.equal(sent.ok, true)
    assert.equal(sent.id, "out-1")
    assert.equal(enqueued[0].channel, "lark")
    assert.deepEqual(enqueued[0].payload, { chatId: "oc_demo", userId: "", text: "hello" })
    const listed = await handleRequest(ctx, { id: "list", cmd: "outbox list", limit: 5, status: "pending", channel: "lark" })
    assert.equal(listed.messages[0].limit, 5)
    const ran = await handleRequest(ctx, { id: "run", cmd: "outbox run" })
    assert.equal(ran.completed, 1)
    assert.deepEqual(ran.counts, { pending: 1, sent: 1 })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("handleRequest：watch add/list/remove 落地到 book", async () => {
  const dir = tmpDir()
  try {
    const cfg = mkCfg(dir)
    const ctx = mkCtx(cfg)

    let r = await handleRequest(ctx, { id: "1", cmd: "watch add", target: "conv-X", repo: "r", number: 7, notifyTo: "boss" })
    assert.equal(r.ok, true)
    assert.equal(r.watcher.target, "conv-X")
    assert.equal(r.watcher.repo, "r")
    assert.equal(r.watcher.issueKey, "r#7", "repo+number 要推出 issueKey，否则工单状态与关单都不会推进")

    r = await handleRequest(ctx, { id: "2", cmd: "watch list" })
    assert.equal(r.ok, true)
    assert.equal(r.watchers.length, 1)
    assert.equal(r.watchers[0].target, "conv-X")

    // book 里也真的落了
    const book = new Book(cfg.stateFile)
    assert.equal(book.watch.length, 1)
    assert.equal(book.watch[0].target, "conv-X")

    r = await handleRequest(ctx, { id: "3", cmd: "watch remove", target: "conv-X" })
    assert.equal(r.ok, true)
    assert.equal(r.removed, true)

    r = await handleRequest(ctx, { id: "4", cmd: "watch list" })
    assert.equal(r.watchers.length, 0)
    assert.equal(new Book(cfg.stateFile).watch.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("handleRequest：poll 走注入的 poll 函数；stop 返回 stopping", async () => {
  const dir = tmpDir()
  try {
    const cfg = mkCfg(dir)
    let polled = 0
    const ctx = mkCtx(cfg, { poll: async () => ({ checked: 1, settled: 1, notified: 1 }) })
    ctx.poll = async () => {
      polled++
      return { checked: 1, settled: 1, notified: 1 }
    }
    const r = await handleRequest(ctx, { id: "1", cmd: "poll" })
    assert.equal(r.ok, true)
    assert.equal(r.checked, 1)
    assert.equal(polled, 1)

    const s = await handleRequest(ctx, { id: "2", cmd: "stop" })
    assert.equal(s.ok, true)
    assert.equal(s.stopping, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI 参数：重复 --repo 保留全部值，单个参数行为不变", () => {
  const repeated = parseArgs(["dispatch", "yyzl/demo#7", "--repo", "yyzl/demo-b", "--repo=yyzl/demo-c"])
  assert.deepEqual(repeated.flags.repo, ["yyzl/demo-b", "yyzl/demo-c"])
  const single = parseArgs(["dispatch", "yyzl/demo#7", "--repo", "yyzl/demo-b"])
  assert.equal(single.flags.repo, "yyzl/demo-b")
})

// 服务级 ctx 不带账本（只有 state/cfg/dws/engine），dispatch 这条 RPC 必须自己兜底开 Book，
// 否则 handleIssue 一进来读 book.issue(key) 就崩：Cannot read properties of undefined (reading 'issue')。
// pickup.maxRunning 只约束定时巡检；即使已经达到上限，agent 主动 dispatch 也必须能派。
// 准入检查：dispatch 必须看到 ready-for-agent，否则提醒 agent 出方案 + 邮件决策；--force 显式跳过。
// decide：router agent 消费 issue.decision 时调它开决策会话。不校验 ready-for-agent，不走编排会话。

