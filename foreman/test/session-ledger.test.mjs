// foreman sessions：载体无关的会话账本列表——各载体适配器自己读账本、给续说命令。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { makeSessionAdapter } from "../src/workflow/adapters/session.mjs"
import { ZcodeSessionAdapter } from "../src/workflow/adapters/zcode.mjs"
import { DoubaoSessionAdapter } from "../src/workflow/adapters/doubao.mjs"

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foreman-sessions-ledger-"))
}

test("zcode 适配器 sessions：读账本按 updatedAt 倒序，带 zcode --resume 续说命令", () => {
  const dir = tmpDir()
  const ledgerFile = path.join(dir, "zcode-sessions.json")
  fs.writeFileSync(ledgerFile, JSON.stringify({
    version: 1,
    sessions: {
      old: { key: "old", name: "旧会话", convId: "wA:p1", sessionId: "sess_old", status: "done", lastReply: "旧回复", updatedAt: 1000 },
      new: { key: "new", name: "新会话", convId: "wB:p1", sessionId: "", status: "running", lastReply: "跑着呢", updatedAt: 2000 },
      bad: { key: "bad", name: "失败会话", convId: "wC:p1", sessionId: "sess_bad", status: "error", error: "炸了", lastReply: "", updatedAt: 1500 },
    },
    aliases: {},
  }))
  const adapter = new ZcodeSessionAdapter({ cfg: { stateFile: path.join(dir, "state.json"), agent: "zcode", zcode: { ledger: ledgerFile, bin: "zcode", tuiBin: "zcode" } }, log: () => {} })
  const r = adapter.sessions()
  assert.equal(r.source, ledgerFile)
  assert.deepEqual(r.sessions.map((s) => s.name), ["新会话", "失败会话", "旧会话"])
  assert.equal(r.sessions[0].resume, "首轮运行中，结束后出 sessionId", "还没 sessionId 的给占位说明")
  assert.equal(r.sessions[1].resume, "zcode --resume sess_bad")
  assert.equal(r.sessions[1].status, "error")
  assert.equal(r.sessions[1].error, "炸了")
  assert.equal(r.sessions[2].resume, "zcode --resume sess_old")
  assert.match(r.sessions[2].replyTail, /旧回复/)
  assert.match(r.note, /zcode --resume/)
})

test("zcode 适配器 sessions：账本文件不存在时返回空清单不炸", () => {
  const dir = tmpDir()
  const adapter = new ZcodeSessionAdapter({ cfg: { stateFile: path.join(dir, "state.json"), agent: "zcode", zcode: { ledger: path.join(dir, "没有这个.json") } }, log: () => {} })
  const r = adapter.sessions()
  assert.deepEqual(r.sessions, [])
  assert.equal(r.source, path.join(dir, "没有这个.json"))
})

test("豆包适配器 sessions：读 dws 账本，带 dws send 续说命令", () => {
  const dir = tmpDir()
  const stateFile = path.join(dir, "state.json")
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    sessions: {
      smoke: { name: "冒烟", convId: "38452216608259330", reply: { finished: true, status: "Success", tail: "你好！有什么可以帮你的？" }, updatedAt: "2026-11-10T08:29:24.217Z" },
      busy: { name: "跑着呢", convId: "38450000000000001", reply: { finished: false, status: "Running", tail: "干到一半" }, updatedAt: "2026-11-11T08:29:24.217Z" },
      broken: { name: "失败", convId: "38450000000000002", reply: { finished: true, status: "Failed", error: "超时", tail: "" }, updatedAt: "2026-11-09T08:29:24.217Z" },
    },
  }))
  const adapter = new DoubaoSessionAdapter({ cfg: { agent: "dws", dws: { stateFile, bin: "dws" } }, log: () => {} })
  const r = adapter.sessions()
  assert.equal(r.source, stateFile)
  assert.deepEqual(r.sessions.map((s) => s.name), ["跑着呢", "冒烟", "失败"])
  assert.equal(r.sessions[0].status, "running")
  assert.equal(r.sessions[1].status, "done")
  assert.match(r.sessions[1].replyTail, /你好/)
  assert.equal(r.sessions[2].status, "error")
  assert.equal(r.sessions[2].error, "超时")
  assert.match(r.sessions[1].resume, /^dws send "冒烟"/)
})

test("noop 适配器 sessions：空清单 + 说明", async () => {
  const adapter = makeSessionAdapter({ agent: "noop" })
  const r = await adapter.sessions()
  assert.deepEqual(r.sessions, [])
  assert.match(r.note, /noop/)
})
