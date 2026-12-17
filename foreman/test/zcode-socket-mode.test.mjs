// socket 模式接入用例：herdrcore 接入后，zcode 驱动的热路径（状态/读屏/提交/清单）
// 优先走 herdr server socket；socket 假服务与 CLI 假命令并存，验证路由与回落语义。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ZcodeSessionAdapter } from "../src/workflow/adapters/zcode.mjs"
import { startHerdrServerFake } from "./fixtures/herdr-server-fake.mjs"

const HERDR_FAKE = path.join(import.meta.dirname, "fixtures", "herdr-fake.mjs")
const RUNTIME_FAKE = path.join(import.meta.dirname, "fixtures", "zcode-runtime-fake.cjs")

// 最小版适配器夹具：CLI 假命令（冷路径）+ HERDR_SOCKET_PATH 指向 socket 假服务（热路径）。
function makeSocketAdapter({ dir, socketPath, logs }) {
  const got = logs ?? []
  const stateFile = path.join(dir, "herdr-fake-state.json")
  const prev = { state: process.env.HERDR_FAKE_STATE, settings: process.env.ZCODE_CLI_SETTINGS_FILE }
  process.env.HERDR_FAKE_STATE = stateFile
  const pluginDir = path.join(dir, "fake-plugin")
  fs.mkdirSync(path.join(pluginDir, ".zcode-plugin"), { recursive: true })
  fs.writeFileSync(path.join(pluginDir, ".zcode-plugin", "plugin.json"), JSON.stringify({ name: "herdr-zcode", version: "0.0.0" }))
  fs.writeFileSync(path.join(dir, "setting.json"), JSON.stringify({ plugins: { dirs: [pluginDir] } }))
  process.env.ZCODE_CLI_SETTINGS_FILE = path.join(dir, "setting.json")
  const adapter = new ZcodeSessionAdapter({
    cfg: {
      stateFile: path.join(dir, "state.json"),
      agent: "zcode",
      zcode: {
        bin: `node ${RUNTIME_FAKE}`,
        ledger: path.join(dir, "zcode-sessions.json"),
        fallbackDir: path.join(dir, "no-project"),
        socketPath,
      },
      herdr: { bin: `node ${HERDR_FAKE}`, enabled: true },
    },
    log: (m) => got.push(m),
  })
  return {
    adapter,
    logs: got,
    cleanup: () => {
      try {
        adapter.driver.dispose()
      } catch {}
      if (prev.state === undefined) delete process.env.HERDR_FAKE_STATE
      else process.env.HERDR_FAKE_STATE = prev.state
      if (prev.settings === undefined) delete process.env.ZCODE_CLI_SETTINGS_FILE
      else process.env.ZCODE_CLI_SETTINGS_FILE = prev.settings
    },
  }
}

function putEntry(adapter, key, paneId) {
  adapter.driver.ledger.put({ key, name: key, paneId, cwd: "/tmp", status: "running", lastReply: "", updatedAt: Date.now() })
}

test("socket 模式：runningMap/status 走 herdr server socket", async (t) => {
  const fake = startHerdrServerFake({
    agents: [
      { agent_status: "working", pane_id: "wS:p1", state_change_seq: 5 },
      { agent_status: "idle", pane_id: "wS:p2", state_change_seq: 9 },
    ],
  })
  const { path: sockPath } = await fake.listen()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-zcode-sock-"))
  const { adapter, cleanup } = makeSocketAdapter({ dir, socketPath: sockPath })
  t.after(async () => {
    cleanup()
    await fake.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  // 账本条目：无 sessionId → turnState unknown → 插件真值来自 socket
  putEntry(adapter, "sock-1", "wS:p1")
  putEntry(adapter, "sock-2", "wS:p2")
  const map = await adapter.runningMap()
  assert.equal(map["sock-1"]?.running, true, "socket 报 working → running")
  assert.equal(map["sock-2"]?.running, false, "socket 报 idle 且无 db 轮次 → 不在跑")
  const st = await adapter.status("sock-1")
  assert.equal(st.streaming, true, "status 流式=在跑")
  assert.ok(fake.calls()["agent.list"] >= 1, "agent.list 走 socket")
  // 缓存命中后 agent.get 可以完全不发生（状态来自 feed/清单回填）
})

test("socket 模式：queue 撞 blocked → server 拒发映射 agent_blocked", async (t) => {
  const fake = startHerdrServerFake({ agents: [{ agent_status: "blocked", pane_id: "wS:p3", state_change_seq: 3 }] })
  const { path: sockPath } = await fake.listen()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-zcode-sock-"))
  const { adapter, cleanup } = makeSocketAdapter({ dir, socketPath: sockPath })
  t.after(async () => {
    cleanup()
    await fake.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  putEntry(adapter, "sock-3", "wS:p3")
  await assert.rejects(
    () => adapter.driver.queue("sock-3", "插队消息"),
    (e) => e?.code === "agent_blocked" || /blocked/i.test(String(e?.message ?? "")),
    "blocked 由 server 拒发",
  )
  assert.equal(fake.prompts().length, 0, "blocked 的输入不落账")
})

test("socket 不可用：热路径自动回落 CLI（open/status 整链不炸）", async (t) => {
  const bogus = path.join(os.tmpdir(), `不存在的-herdr-${Date.now()}.sock`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-zcode-sock-"))
  const { adapter, logs, cleanup, repoDir } = (() => {
    const logs = []
    const stateFile = path.join(dir, "herdr-fake-state.json")
    const prev = { state: process.env.HERDR_FAKE_STATE, settings: process.env.ZCODE_CLI_SETTINGS_FILE }
    process.env.HERDR_FAKE_STATE = stateFile
    const repoDir = path.join(dir, "repo")
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true })
    const pluginDir = path.join(dir, "fake-plugin")
    fs.mkdirSync(path.join(pluginDir, ".zcode-plugin"), { recursive: true })
    fs.writeFileSync(path.join(pluginDir, ".zcode-plugin", "plugin.json"), JSON.stringify({ name: "herdr-zcode", version: "0.0.0" }))
    fs.writeFileSync(path.join(dir, "setting.json"), JSON.stringify({ plugins: { dirs: [pluginDir] } }))
    process.env.ZCODE_CLI_SETTINGS_FILE = path.join(dir, "setting.json")
    const adapter = new ZcodeSessionAdapter({
      cfg: {
        stateFile: path.join(dir, "state.json"),
        agent: "zcode",
        zcode: { bin: `node ${RUNTIME_FAKE}`, ledger: path.join(dir, "zcode-sessions.json"), fallbackDir: path.join(dir, "no-project"), socketPath: bogus },
        herdr: { bin: `node ${HERDR_FAKE}`, enabled: true },
      },
      log: (m) => logs.push(m),
    })
    return { adapter, logs, repoDir, cleanup: () => {
      if (prev.state === undefined) delete process.env.HERDR_FAKE_STATE
      else process.env.HERDR_FAKE_STATE = prev.state
      if (prev.settings === undefined) delete process.env.ZCODE_CLI_SETTINGS_FILE
      else process.env.ZCODE_CLI_SETTINGS_FILE = prev.settings
    } }
  })()
  t.after(() => {
    cleanup()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  // 冷路径 open（CLI）→ 热路径 status（socket 不可用自动回落 CLI），整链不炸
  const out = await adapter.openExecution({ name: "回落用例", repo: repoDir, prompt: "你好" })
  assert.equal(out.ok, true)
  const st = await adapter.status(out.convId)
  assert.ok(st, "socket 不可用时 status 经 CLI 照常返回")
  assert.ok(logs.some((m) => String(m).includes("回落 CLI")), "有降级日志")
})

test("socket 模式：事件缓存生效——状态变更经推送即时反映，不再发 agent list", async (t) => {
  const fake = startHerdrServerFake({
    agents: [{ agent_status: "working", pane_id: "wS:p9", state_change_seq: 4 }],
  })
  const { path: sockPath } = await fake.listen()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-zcode-sock-"))
  const { adapter, cleanup } = makeSocketAdapter({ dir, socketPath: sockPath })
  t.after(async () => {
    cleanup()
    await fake.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  putEntry(adapter, "sock-9", "wS:p9")
  // 常驻服务启动时会挂 onAgentStatusChange → 事件 feed 在此启动（懒启动）
  adapter.driver.onAgentStatusChange(() => {})
  // 第一轮：缓存未命中 → agent list 对账
  const map1 = await adapter.runningMap()
  assert.equal(map1["sock-9"]?.running, true)
  const callsAfterFirst = fake.calls()["agent.list"] ?? 0
  assert.ok(callsAfterFirst >= 1)
  // 推送状态变更事件（feed → 缓存）
  fake.pushEvent({ type: "pane.agent_status_changed", pane_id: "wS:p9", agent_status: "idle", state_change_seq: 5 })
  await new Promise((r) => setTimeout(r, 200))
  // 第二轮：缓存命中 → 不再发 agent list
  const map2 = await adapter.runningMap()
  assert.equal(map2["sock-9"]?.running, false, "推送的 idle 即时反映")
  assert.equal(fake.calls()["agent.list"] ?? 0, callsAfterFirst, "缓存命中不再发 agent list")
})
