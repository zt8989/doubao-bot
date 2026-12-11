// 显式 task 账本（agent_tasks 表，与 inbox/outbox 同库同风格）：
// 增改查、memo/绑定持久化，以及 task close 的串联收摊（archive × N + closeIssue × N，逐条容错）。
import test from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { TaskStore } from "../src/core/taskstore.mjs"
import { handleRequest } from "../src/service.mjs"

function db() {
  return new DatabaseSync(":memory:")
}

test("TaskStore：增改查与持久化（含 memo 重启不失效语义）", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-task-")), "console.db")
  const store = new TaskStore(new DatabaseSync(file))
  store.new("task-147", { memo: "缺省位反转", issues: ["yyzl/win-ai-harness#147", "yyzl/yyjz-oa-frontend#147"] })
  store.bind("task-147", { agent: "foreman-coder-147" })
  assert.deepEqual(store.get("task-147").issues, ["yyzl/win-ai-harness#147", "yyzl/yyjz-oa-frontend#147"])
  assert.deepEqual(store.get("task-147").agents, ["foreman-coder-147"])
  assert.equal(store.get("task-147").state, "open")
  store.memo("task-147", "改口径：空位=缺省关")
  assert.equal(store.get("task-147").memo, "改口径：空位=缺省关")

  // 重开同一个 db 文件 = 重启场景：task 与 memo 都在
  const store2 = new TaskStore(new DatabaseSync(file))
  assert.equal(store2.get("task-147").memo, "改口径：空位=缺省关")
  assert.equal(store2.list().length, 1)
  assert.equal(store2.list({ state: "open" }).length, 1)

  // 关闭后 state 变、closedAt 落、数据不删
  store2.close("task-147")
  const closed = store2.get("task-147")
  assert.equal(closed.state, "closed")
  assert.ok(closed.closedAt)
  assert.equal(store2.list({ state: "open" }).length, 0)
  fs.rmSync(path.dirname(file), { recursive: true, force: true })
})

test("TaskStore：重复名拒绝、缺名拒绝、bind/unbind 去重", () => {
  const store = new TaskStore(db())
  store.new("t1", { memo: "g1" })
  assert.throws(() => store.new("t1", { memo: "g" }), /已存在/)
  assert.throws(() => store.new(""), /名称不能为空/)
  assert.throws(() => store.new("t2"), /必须携带 Goal/, "Goal 必填")
  assert.throws(() => store.get("不存在") ?? store.close("不存在"), /没有这个 task/)
  store.bind("t1", { agent: "a1" })
  store.bind("t1", { agent: "a1" })
  assert.deepEqual(store.get("t1").agents, ["a1"], "重复 bind 去重")
  store.unbind("t1", { agent: "a1" })
  assert.deepEqual(store.get("t1").agents, [])
})

test("task close RPC：串联 archive 全部 agent + closeIssue 全部工单，单条失败不中断，task 落 closed", async () => {
  const store = new TaskStore(db())
  store.new("batch-a", { memo: "收摊验证", issues: ["demo/x#1", "demo/x#2", "bad-format", "demo/x#3"] })
  store.bind("batch-a", { agent: "coder-1" })
  store.bind("batch-a", { agent: "coder-2" })
  store.bind("batch-a", { agent: "reviewer-1" })

  const archived = []
  const closedIssues = []
  const ctx = {
    cfg: { stateFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fm-task-svc-")), "state.json") },
    tasks: store,
    log: () => {},
    session: {
      archive: async (target) => {
        archived.push(target)
        if (target === "reviewer-1") throw new Error("当前会话守卫拒绝")
        return { ok: true }
      },
    },
    gitea: {
      closeIssue: async (repo, number) => {
        closedIssues.push(`${repo}#${number}`)
        if (number === 2) throw new Error("工单已关闭")
      },
    },
  }
  const r = await handleRequest(ctx, { id: "t", cmd: "task close", name: "batch-a" })
  assert.equal(r.ok, true)
  // agent：成功 2、守卫拒绝 1（继续串行不中断）
  assert.deepEqual(r.archived.sort(), ["coder-1", "coder-2"])
  assert.deepEqual(r.archiveFailed, [{ agent: "reviewer-1", error: "当前会话守卫拒绝" }])
  // 工单：成功 2（#1 #3）、服务端错 1、格式错 1
  assert.deepEqual(r.closed.sort(), ["demo/x#1", "demo/x#3"])
  assert.equal(r.closeFailed.length, 2)
  assert.deepEqual(r.closeFailed.map((f) => f.issue).sort(), ["bad-format", "demo/x#2"])
  // 全部工单/agent 都被尝试过
  assert.deepEqual(closedIssues.sort(), ["demo/x#1", "demo/x#2", "demo/x#3"])
  assert.equal(store.get("batch-a").state, "closed", "串联后 task 落 closed（数据保留，memo 留档）")

  // 不存在的 task
  const miss = await handleRequest(ctx, { id: "t", cmd: "task close", name: "没有" })
  assert.equal(miss.ok, false)
  assert.equal(miss.error, "task-not-found")
})
