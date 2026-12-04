// 合并目标巡检：扫已合并 PR 按 base 分支记心跳 target。不出网，gitea 用假适配器、inbox 用内存 kv。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { mergeWatchOnce, targetOfBase } from "../src/mergewatch.mjs"
import { Book } from "../src/book.mjs"

const pr = (over = {}) => ({
  number: 1,
  title: "某改动",
  url: "http://gitea.test/o/r/pulls/1",
  author: "alice",
  merged: true,
  mergedAt: "2026-11-30T01:00:00Z",
  base: "master",
  ...over,
})

function fixture({ pulls = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-mergewatch-"))
  const kv = new Map()
  const inbox = {
    scheduleSetting: (id) => kv.get(id),
    saveScheduleSetting: (id, payload) => kv.set(id, payload),
  }
  const gitea = {
    listPulls: async (repo, { page }) => pulls[repo]?.[page - 1] ?? [],
  }
  const cfg = {
    stateFile: path.join(dir, "state.json"),
    repos: [{ repo: "o/r" }, { repo: "o/r2" }],
  }
  const ctx = { state: {}, cfg, gitea, inbox, log: () => {} }
  return { ctx, kv }
}

test("targetOfBase：剥 owner: 前缀后按 hotfix 前缀判定", () => {
  assert.equal(targetOfBase("owner:hotfix"), "hotfix")
  assert.equal(targetOfBase("hotfix/1123-fix"), "hotfix")
  assert.equal(targetOfBase("hotfix"), "hotfix")
  assert.equal(targetOfBase("owner:sit"), "sit")
  assert.equal(targetOfBase("sit"), "sit")
  assert.equal(targetOfBase("master"), "sit")
  assert.equal(targetOfBase(""), "sit")
  assert.equal(targetOfBase(null), "sit")
})

test("mergeWatchOnce：hotfix 合并记 hotfix，其余记 sit，closed 未合并不理会", async () => {
  const { ctx, kv } = fixture({
    pulls: {
      "o/r": [[
        pr({ number: 1, base: "yyzl:hotfix", mergedAt: "2026-11-30T01:00:00Z" }),
        pr({ number: 2, base: "sit", mergedAt: "2026-11-30T02:00:00Z" }),
        pr({ number: 3, merged: false, base: "hotfix" }), // 关闭但没合并
      ]],
    },
  })
  const r = await mergeWatchOnce(ctx)
  assert.equal(r.ok, true)
  assert.equal(r.scanned, 2)
  // last-merge-wins：最新 mergedAt 是 #2（sit）
  assert.equal(kv.get("teleagentTarget")?.target, "sit")
  assert.equal(kv.get("teleagentTarget")?.pr, 2)
  assert.equal(kv.get("teleagentTarget")?.base, "sit")
  // 账本：合并过的打 mergeCheckedAt，未合并不打
  const book = new Book(ctx.cfg.stateFile)
  assert.ok(book.prSeen["o/r#1"]?.mergeCheckedAt)
  assert.equal(book.prSeen["o/r#1"]?.mergeTarget, "hotfix")
  assert.ok(book.prSeen["o/r#2"]?.mergeCheckedAt)
  assert.equal(book.prSeen["o/r#3"]?.mergeCheckedAt, undefined)
})

test("mergeWatchOnce：多仓多 PR 取 mergedAt 最新那单", async () => {
  const { ctx, kv } = fixture({
    pulls: {
      "o/r": [[pr({ number: 1, base: "sit", mergedAt: "2026-11-30T01:00:00Z" })]],
      "o/r2": [[pr({ number: 9, base: "hotfix", mergedAt: "2026-11-30T09:00:00Z" })]],
    },
  })
  const r = await mergeWatchOnce(ctx)
  assert.equal(r.ok, true)
  assert.equal(r.scanned, 2)
  assert.equal(kv.get("teleagentTarget")?.target, "hotfix")
  assert.equal(kv.get("teleagentTarget")?.repo, "o/r2")
})

test("mergeWatchOnce：mergeCheckedAt 去重，二轮不覆写 target", async () => {
  const { ctx, kv } = fixture({
    pulls: { "o/r": [[pr({ number: 1, base: "hotfix", mergedAt: "2026-11-30T01:00:00Z" })]] },
  })
  await mergeWatchOnce(ctx)
  assert.equal(kv.get("teleagentTarget")?.target, "hotfix")
  // 二轮：没有新合并，target 原样保留
  const r2 = await mergeWatchOnce(ctx)
  assert.equal(r2.ok, true)
  assert.equal(r2.scanned, 0)
  assert.equal(kv.get("teleagentTarget")?.target, "hotfix")
})

test("mergeWatchOnce：新合并覆盖上一轮 target", async () => {
  const { ctx, kv } = fixture({ pulls: { "o/r": [[pr({ number: 1, base: "hotfix", mergedAt: "2026-11-30T01:00:00Z" })]] } })
  await mergeWatchOnce(ctx)
  assert.equal(kv.get("teleagentTarget")?.target, "hotfix")
  // 拉新账本模拟下一轮看到新合并（假适配器返回新 PR）
  ctx.gitea.listPulls = async () => [pr({ number: 2, base: "master", mergedAt: "2026-11-30T05:00:00Z" })]
  await mergeWatchOnce(ctx)
  assert.equal(kv.get("teleagentTarget")?.target, "sit")
  assert.equal(kv.get("teleagentTarget")?.pr, 2)
})

test("mergeWatchOnce：enabled=false 跳过，force 照跑", async () => {
  const { ctx, kv } = fixture({ pulls: { "o/r": [[pr({ base: "hotfix" })]] } })
  ctx.cfg.mergeWatch = { enabled: false }
  const r1 = await mergeWatchOnce(ctx)
  assert.equal(r1.skipped, "disabled")
  assert.equal(kv.get("teleagentTarget"), undefined)
  const r2 = await mergeWatchOnce(ctx, { force: true })
  assert.equal(r2.ok, true)
  assert.equal(kv.get("teleagentTarget")?.target, "hotfix")
})

test("mergeWatchOnce：首轮历史全量打标，target 等于最新合并的归属", async () => {
  // 首轮就遇到整页历史合并（时间乱序给出），取 mergedAt 最大的
  const { ctx, kv } = fixture({
    pulls: {
      "o/r": [[
        pr({ number: 1, base: "hotfix", mergedAt: "2026-11-01T01:00:00Z" }),
        pr({ number: 2, base: "master", mergedAt: "2026-11-20T01:00:00Z" }),
        pr({ number: 3, base: "sit", mergedAt: "2026-11-10T01:00:00Z" }),
      ]],
    },
  })
  await mergeWatchOnce(ctx)
  assert.equal(kv.get("teleagentTarget")?.target, "sit")
  assert.equal(kv.get("teleagentTarget")?.pr, 2)
})
