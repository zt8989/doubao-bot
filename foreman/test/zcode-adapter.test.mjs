import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ZcodeSessionAdapter } from "../src/workflow/adapters/zcode.mjs"
import { makeSessionAdapter, assertSessionAdapter } from "../src/workflow/adapters/session.mjs"
import { resolveZcodeCommand, resolveHerdrCommand, resolveZcodeRuntimeCjs, ZcodeLedger } from "../src/zcodedrv.mjs"
import { loadConfig } from "../src/config.mjs"

const HERDR_FAKE = path.join(import.meta.dirname, "fixtures", "herdr-fake.mjs")
const RUNTIME_FAKE = path.join(import.meta.dirname, "fixtures", "zcode-runtime-fake.cjs")

function tmpDir(prefix = "foreman-zcode-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function tmpConfig(obj) {
  const dir = tmpDir("foreman-cfg-")
  const file = path.join(dir, "foreman.json")
  fs.writeFileSync(file, JSON.stringify(obj))
  return file
}

// herdr 载体的适配器：假 herdr CLI + 假 runtime，状态隔离到临时目录。
function makeHerdrAdapter({ logs, workMs, block, goneMs, bg, busyScreen, birthScreen, zcodeMode, fallbackDir, idleExitSeconds, routerIdleExitSeconds } = {}) {
  const dir = tmpDir()
  const got = logs ?? []
  const stateFile = path.join(dir, "herdr-fake-state.json")
  process.env.HERDR_FAKE_STATE = stateFile
  // 显式 repo 校验（工单 #11）要求 git 仓库：给每个适配器配一个带 .git 的假仓库供用例取用。
  const repoDir = path.join(dir, "repo")
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true })
  // 工单 #12：bg=1 时 turn 结束后屏幕保留「in background」（后台 exec 还在跑的误报场景）
  if (bg) process.env.HERDR_FAKE_BG_SCREEN = "1"
  else delete process.env.HERDR_FAKE_BG_SCREEN
  if (workMs) process.env.HERDR_FAKE_WORK_MS = String(workMs)
  else delete process.env.HERDR_FAKE_WORK_MS
  if (block) process.env.HERDR_FAKE_BLOCK = "1"
  else delete process.env.HERDR_FAKE_BLOCK
  if (goneMs) process.env.HERDR_FAKE_GONE_MS = String(goneMs)
  else delete process.env.HERDR_FAKE_GONE_MS
  if (busyScreen) process.env.HERDR_FAKE_BUSY_SCREEN = "1"
  else delete process.env.HERDR_FAKE_BUSY_SCREEN
  if (birthScreen) process.env.HERDR_FAKE_BIRTH_SCREEN = "1"
  else delete process.env.HERDR_FAKE_BIRTH_SCREEN
  // 插件检查走 ZCODE_CLI_SETTINGS_FILE：伪造一个挂了 herdr-zcode 的 setting.json
  const pluginDir = path.join(dir, "fake-plugin")
  fs.mkdirSync(path.join(pluginDir, ".zcode-plugin"), { recursive: true })
  fs.writeFileSync(path.join(pluginDir, ".zcode-plugin", "plugin.json"), JSON.stringify({ name: "herdr-zcode", version: "0.0.0" }))
  fs.writeFileSync(path.join(dir, "setting.json"), JSON.stringify({ plugins: { dirs: [pluginDir] } }))
  const prevSettings = process.env.ZCODE_CLI_SETTINGS_FILE
  process.env.ZCODE_CLI_SETTINGS_FILE = path.join(dir, "setting.json")
  const adapter = new ZcodeSessionAdapter({
    cfg: {
      stateFile: path.join(dir, "state.json"),
      agent: "zcode",
      zcode: { bin: `node ${RUNTIME_FAKE}`, ledger: path.join(dir, "zcode-sessions.json"), fallbackDir: fallbackDir ?? path.join(dir, "no-project"), ...(zcodeMode !== undefined ? { mode: zcodeMode } : {}), ...(idleExitSeconds !== undefined ? { idleExitSeconds } : {}), ...(routerIdleExitSeconds !== undefined ? { routerIdleExitSeconds } : {}) },
      herdr: { bin: `node ${HERDR_FAKE}`, enabled: true },
    },
    log: (m) => got.push(m),
  })
  const cleanup = () => {
    // 停掉空闲退进程定时器：定时器会按当前 env 打 herdr，不扫会串到下一个用例。
    try {
      adapter.driver.dispose()
    } catch {}
    // 空闲退进程用例（HERDR_FAKE_TUI_PROC=1）起的假 TUI 子进程：清场时全部杀掉。
    try {
      const st = JSON.parse(fs.readFileSync(path.join(dir, "herdr-fake-state.json"), "utf8"))
      for (const p of Object.values(st.panes ?? {})) {
        if (p?.tuiPid > 0) {
          try {
            process.kill(p.tuiPid, "SIGKILL")
          } catch {}
        }
      }
    } catch {}
    delete process.env.HERDR_FAKE_STATE
    delete process.env.HERDR_FAKE_WORK_MS
    delete process.env.HERDR_FAKE_BLOCK
    delete process.env.HERDR_FAKE_GONE_MS
    delete process.env.HERDR_FAKE_BUSY_SCREEN
    delete process.env.HERDR_FAKE_BIRTH_SCREEN
    delete process.env.HERDR_FAKE_BG_SCREEN
    if (prevSettings === undefined) delete process.env.ZCODE_CLI_SETTINGS_FILE
    else process.env.ZCODE_CLI_SETTINGS_FILE = prevSettings
  }
  return { adapter, dir, repoDir, logs: got, cleanup }
}

test("resolveZcodeCommand：显式命令 > PATH 上的 zcode", () => {
  // 显式带空格的一条命令（wrapper / 测试假 bin）
  assert.deepEqual(resolveZcodeCommand("node /x/fake.cjs"), { cmd: "node", baseArgs: ["/x/fake.cjs"] })
  // PATH 上有 zcode 就用 PATH 的
  assert.deepEqual(resolveZcodeCommand("", { exists: (p) => p === "/usr/local/bin/zcode", platform: "darwin" }), {
    cmd: "/usr/local/bin/zcode",
    baseArgs: [],
  })
  // 啥都没有也别炸：留个裸命令让 start() 报可读错误
  assert.deepEqual(resolveZcodeCommand("", { exists: () => false, platform: "linux" }), { cmd: "zcode", baseArgs: [] })
  // 显式可执行名原样透传
  assert.deepEqual(resolveZcodeCommand("zc"), { cmd: "zc", baseArgs: [] })
})

test("resolveHerdrCommand：与 zcode 同一套解析规则（无桌面兜底）", () => {
  assert.deepEqual(resolveHerdrCommand("node /x/fake.mjs"), { cmd: "node", baseArgs: ["/x/fake.mjs"] })
  assert.deepEqual(resolveHerdrCommand("", { exists: (p) => p === "/opt/hb/bin/herdr", pathEnv: "/opt/hb/bin:/usr/bin" }), { cmd: "/opt/hb/bin/herdr", baseArgs: [] })
  assert.deepEqual(resolveHerdrCommand("", { exists: () => false, pathEnv: "/opt/hb/bin", platform: "linux" }), { cmd: "herdr", baseArgs: [] })
})

test("resolveZcodeRuntimeCjs：pane 里要的是裸 runtime，不是启动器", () => {
  // 显式 tuiBin 优先
  assert.deepEqual(resolveZcodeRuntimeCjs("node /x/zcode.cjs", { cmd: "zcode", baseArgs: [] }), { cmd: "node", baseArgs: ["/x/zcode.cjs"] })
  // bin 配置本身就是 .cjs：直接用
  assert.deepEqual(resolveZcodeRuntimeCjs("", { cmd: "node", baseArgs: ["/x/runtime.cjs"] }), { cmd: "node", baseArgs: ["/x/runtime.cjs"] })
  // npm 全局 bin（bin/zcode.js，可能经无扩展名符号链接）→ 同包 vendor/zcode.cjs
  const pkg = tmpDir("fake-pkg-")
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true })
  fs.mkdirSync(path.join(pkg, "vendor"), { recursive: true })
  fs.writeFileSync(path.join(pkg, "bin", "zcode.js"), "// launcher")
  fs.writeFileSync(path.join(pkg, "vendor", "zcode.cjs"), "// runtime")
  const fromLauncher = resolveZcodeRuntimeCjs("", { cmd: path.join(pkg, "bin", "zcode.js"), baseArgs: [] })
  assert.equal(fromLauncher.cmd, process.execPath)
  const realPkg = fs.realpathSync(pkg) // cmd 走 realpath（/tmp → /private/tmp 这类）
  assert.deepEqual(fromLauncher.baseArgs, [path.join(realPkg, "vendor", "zcode.cjs")])
  // 无扩展名符号链接（npm -g 的真实形态）也要能解析回包
  const link = path.join(tmpDir("fake-link-"), "zcode")
  fs.symlinkSync(path.join(pkg, "bin", "zcode.js"), link)
  const fromLink = resolveZcodeRuntimeCjs("", { cmd: link, baseArgs: [] })
  assert.deepEqual(fromLink.baseArgs, [path.join(realPkg, "vendor", "zcode.cjs")])
  // 兜底：别的脚本按原样跑（测试假 bin 就是这种）
  assert.deepEqual(resolveZcodeRuntimeCjs("", { cmd: "node", baseArgs: ["/x/other.js"] }), { cmd: "node", baseArgs: ["/x/other.js"] })
})

test("zcode 适配器：契约方法齐全，工厂按 agent=zcode 选中", async () => {
  const { adapter, cleanup } = makeHerdrAdapter()
  try {
    assertSessionAdapter(adapter, "zcode")
    assert.equal(adapter.capabilities.singleInstance, false)
    assert.deepEqual(await adapter.busyWatchers(), [])
    assert.equal(makeSessionAdapter({ agent: "zcode" }).constructor.name, "ZcodeSessionAdapter")
    assert.equal(makeSessionAdapter({ agent: "ZCode" }).constructor.name, "ZcodeSessionAdapter")
  } finally {
    cleanup()
  }
})

test("herdr 启动命令：默认拼 --mode yolo，zcode.mode 配了就跟随", async () => {
  const openAndReadLaunch = async (mode) => {
    const { adapter, cleanup, dir } = makeHerdrAdapter({ workMs: 200, zcodeMode: mode })
    try {
      await adapter.openExecution({ name: `mode-${mode ?? "默认"}`, prompt: "x" })
      const state = JSON.parse(fs.readFileSync(path.join(dir, "herdr-fake-state.json"), "utf8"))
      const launched = Object.values(state.panes).find((p) => p.launched)
      return launched.launchCmd
    } finally {
      cleanup()
    }
  }
  assert.match(await openAndReadLaunch(undefined), /--mode 'yolo'$/, "不配 zcode.mode 时默认 yolo")
  assert.match(await openAndReadLaunch("build"), /--mode 'build'$/, "配了就跟随配置")
})

test("herdr open：阻塞跑完首轮，convId=pane 句柄，回复与轮次留痕都在", async () => {
  const { adapter, cleanup, logs, repoDir } = makeHerdrAdapter({ workMs: 300 })
  try {
    const out = await adapter.openExecution({ name: "工单A", repo: repoDir, prompt: "你好" })
    assert.equal(out.ok, true)
    assert.match(out.convId, /^ws\d+:p1$/)
    assert.match(out.response, /reply\(你好\)/)

    const entry = adapter.driver.resolve("工单A")
    assert.equal(entry.convId, out.convId)
    assert.equal(entry.status, "done")

    const st = await adapter.status("工单A")
    assert.equal(st.streaming, false)
    assert.equal(st.finished, true)
    assert.ok(st.chars > 0)
    assert.equal(st.reply.finished, true)

    const info = await adapter.info("工单A")
    assert.match(info.lastReply, /reply\(你好\)/)
    assert.equal(info.messages.length, 2)
    assert.equal(info.messages[0].role, "user")
    assert.ok(logs.some((m) => m.includes("zcode open 工单A")))
  } finally {
    cleanup()
  }
})

test("herdr 续说与 steer：同一 pane、seq 推进、排队后台语义不变", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 200 })
  try {
    const first = await adapter.openExecution({ name: "会话B", prompt: "第一轮" })
    const paneId = adapter.driver.resolve("会话B").paneId

    await adapter.resumeExecution({ name: "会话B", prompt: "第二轮" })
    const entry = adapter.driver.resolve("会话B")
    assert.equal(entry.paneId, paneId, "续说不换 pane")
    assert.match(entry.lastReply, /reply\(第二轮\)/)

    const steered = await adapter.steer("会话B", "后台补一句")
    assert.equal(steered.ok, true)
    assert.equal(steered.background, true)
    const last = await adapter.driver.waitFinished(first.convId, { timeoutMs: 15000, pollMs: 200 })
    assert.equal(last.finished, true)
    assert.match((await adapter.info("会话B")).lastReply, /reply\(后台补一句\)/)
  } finally {
    cleanup()
  }
})

test("herdr 孤儿对账：重启后 running 条目重新接管——已收工当场落账", async () => {
  const { adapter, cleanup, dir } = makeHerdrAdapter({ workMs: 400 })
  try {
    const out = await adapter.deliver({ name: "孤儿会话", prompt: "首句" })
    await adapter.driver.waitFinished(out.convId, { timeoutMs: 20000, pollMs: 300 })
    assert.equal(adapter.driver.resolve(out.convId).status, "done")

    // 模拟重启孤儿：账本条目被手改回 running（上一进程的 poller 已随进程消失）
    const entry = adapter.driver.resolve(out.convId)
    entry.status = "running"
    adapter.driver.ledger.put(entry)

    // 新进程：同账本同 fake 状态的新驱动实例，pollers 为空
    const cfgB = { stateFile: path.join(dir, "state.json"), agent: "zcode", zcode: { bin: `node ${RUNTIME_FAKE}`, ledger: path.join(dir, "zcode-sessions.json"), fallbackDir: path.join(dir, "no-project") }, herdr: { bin: `node ${HERDR_FAKE}`, enabled: true } }
    const b = new ZcodeSessionAdapter({ cfg: cfgB, log: () => {} })
    assert.equal(b.driver.resolve(out.convId).status, "running")

    // fake 的轮次早已到点（workMs 400）：agent get 时已翻转 idle → 对账当场读屏落账
    const r = await b.driver.reconcileOrphans()
    assert.equal(r.reconciled, 1)
    const healed = b.driver.resolve(out.convId)
    assert.equal(healed.status, "done")
    assert.match(healed.lastReply, /reply\(首句\)/)
  } finally {
    cleanup()
  }
})

test("herdr deliver noWait：伪 id 立刻返回，跑完回填，runningMap 反映 running", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 2500 })
  try {
    const out = await adapter.deliver({ name: "后台会话", prompt: "首句" })
    assert.equal(out.ok, true)
    assert.match(out.convId, /^zcode-/)
    assert.equal(out.background, true)

    const running = await adapter.status(out.convId)
    assert.equal(running.streaming, true)
    // 整包跑时机器忙，等 runningMap 反映出 running（最多 10s）
    let mapRunning = false
    for (let i = 0; i < 20 && !mapRunning; i++) {
      mapRunning = (await adapter.runningMap())[out.convId]?.running === true
      if (!mapRunning) await new Promise((r) => setTimeout(r, 500))
    }
    assert.equal(mapRunning, true)

    const last = await adapter.driver.waitFinished(out.convId, { timeoutMs: 30000, pollMs: 500 })
    assert.equal(last.finished, true)
    assert.match((await adapter.info(out.convId)).lastReply, /reply\(首句\)/)
    const map2 = await adapter.runningMap()
    assert.equal(map2[out.convId].running, false)
  } finally {
    cleanup()
  }
})

test("herdr 超长 prompt：转临时文件指路，agent 读文件内容可回显", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 200 })
  try {
    const big = "长指令".repeat(40 * 1024) // > 90KB
    await adapter.openExecution({ name: "大提示词", prompt: big })
    const info = await adapter.info("大提示词")
    assert.match(info.lastReply, /reply\(attach\)/)
    assert.ok(info.lastReply.includes("长指令"))
  } finally {
    cleanup()
  }
})

test("herdr blocked：权限待批时立刻报错，archive 收尾", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 200, block: true })
  try {
    await assert.rejects(adapter.openExecution({ name: "卡权限", prompt: "x" }), /权限|agent_blocked/)
    assert.equal(adapter.driver.resolve("卡权限").status, "error")
    assert.equal((await adapter.archive("卡权限")).ok, true)
    assert.deepEqual(await adapter.runningMap(), {})
  } finally {
    cleanup()
  }
})

test("herdr 会话建好后转 blocked：续说拒投（不把消息敲进吞输入的 pane）", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 200 })
  try {
    const out = await adapter.deliver({ name: "中途卡死的会话", prompt: "开场" })
    // 等首轮真正跑完（done）再翻 blocked：env 在轮次中途翻会让 fake 轮次永远停在 working
    for (let i = 0; i < 60; i++) {
      if (adapter.driver.resolve(out.convId)?.status === "done") break
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(adapter.driver.resolve(out.convId).status, "done")
    // 之后 pane 卡进 blocked（等子会话审批等）。fake 每次调用现读 env，翻成 blocked。
    process.env.HERDR_FAKE_BLOCK = "1"
    await assert.rejects(adapter.driver.send("中途卡死的会话", "续说消息"), /阻塞|blocked|吞/)
    // 账本记下拒投原因（可见性）；消息留在 Inbox 重试，解除阻塞后重投即恢复
    const entry = adapter.driver.resolve(out.convId)
    assert.match(entry.error ?? "", /阻塞|blocked/)
  } finally {
    cleanup()
  }
})

test("herdr agent 消失（TUI 退出）：续说报 agent_gone，不再把消息敲进空 shell", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 60000, goneMs: 300 })
  try {
    const out = await adapter.deliver({ name: "会掉线的会话", prompt: "开场" })
    // 等 prompt 提交进 fake（working，300ms 后 fake 把 agent 注销）
    for (let i = 0; i < 40; i++) {
      const e = adapter.driver.resolve(out.convId)
      if (e?.paneId) break
      await new Promise((r) => setTimeout(r, 250))
    }
    await adapter.driver.waitFinished(out.convId, { timeoutMs: 15000, pollMs: 200 })
    const entry = adapter.driver.resolve(out.convId)
    assert.equal(entry.status, "error")
    assert.match(entry.error ?? "", /agent.*没了|TUI 进程退了|空 shell|没有 agent/)
    // 后续续说：#submit 前置校验直接拦（不把 prompt 敲进 shell）
    await assert.rejects(adapter.driver.send("会掉线的会话", "你是谁"), /agent.*没了|TUI|空 shell|agent_gone|没有 agent/)
    // queue/notify/steer 排队前同步验活：不再「排队假成功、后台静默失败」
    // （2026-12-09 飞书 router 无回复事故：queue 报成功刷新 lastSentAt，后台才发pane 上 TUI 已退）
    await assert.rejects(adapter.driver.queue(out.convId, "排队消息"), /agent.*没了|TUI|空 shell|agent_gone|没有 agent/)
    await assert.rejects(adapter.driver.notify(out.convId, "通知消息"), /agent.*没了|TUI|空 shell|agent_gone|没有 agent/)
    await assert.rejects(adapter.driver.steer(out.convId, "续说消息"), /agent.*没了|TUI|空 shell|agent_gone|没有 agent/)
  } finally {
    cleanup()
  }
})

test("herdr 假黄灯兜底：插件漏报收工时按屏幕页脚判收工", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 60000 })
  try {
    // stale 模式：轮次完成后 agent get 仍报 working（模拟插件漏报迁移），但 pane read 带 idle 页脚
    process.env.HERDR_FAKE_STALE_WORKING = "1"
    const out = await adapter.deliver({ name: "假黄灯会话", prompt: "首句" })
    for (let i = 0; i < 30; i++) {
      if (adapter.driver.resolve(out.convId)?.status === "done") break
      await new Promise((r) => setTimeout(r, 500))
    }
    const entry = adapter.driver.resolve(out.convId)
    assert.equal(entry.status, "done", "屏幕兜底应在两个轮次内判收工")
    assert.match(entry.lastReply, /首句/)
    assert.match(entry.lastReply, /◈/)
  } finally {
    delete process.env.HERDR_FAKE_STALE_WORKING
    cleanup()
  }
})

test("herdr 忙碌屏幕兜底不误判：表盘+thinking 的在跑画面不许按收工处理（2026-12-09 验收假收工）", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 5000, busyScreen: true })
  try {
    // 无 braille spinner、页脚常驻、只有 🕕 计时表盘和 Thinking · active 能证明在跑：
    // 旧判定只认 🕐，两个轮次后就会把进行中的会话误判收工、把中途画面当最终回复投出去
    const out = await adapter.deliver({ name: "长跑验收", prompt: "全量测试" })
    await new Promise((r) => setTimeout(r, 4500))
    assert.equal(adapter.driver.resolve(out.convId)?.status, "running", "忙碌屏幕两个轮次内不许判收工")
    // 真收工（插件报 idle）后正常落账，最终回复是回显而非中途画面
    await adapter.driver.waitFinished(out.convId, { timeoutMs: 15000, pollMs: 200 })
    const entry = adapter.driver.resolve(out.convId)
    assert.equal(entry.status, "done")
    assert.match(entry.lastReply, /全量测试/)
  } finally {
    cleanup()
  }
})

test("herdr 出生画面兜底不误判：0 tokens 出生画面不许判收工（2026-12-09 researcher-1030 双跑事故）", async () => {
  // 插件漏报（stale working）+ 屏幕只有 idle 页脚带 session 0 tokens：
  // 旧判定看页脚就判收工，把出生画面当最终回复投出去；新判定必须继续等真轮次。
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 60000, birthScreen: true })
  try {
    process.env.HERDR_FAKE_STALE_WORKING = "1"
    const out = await adapter.deliver({ name: "出生会话", prompt: "首句" })
    await new Promise((r) => setTimeout(r, 4500))
    assert.equal(adapter.driver.resolve(out.convId)?.status, "running", "出生画面两个轮次内不许判收工")
  } finally {
    delete process.env.HERDR_FAKE_STALE_WORKING
    cleanup()
  }
})

test("herdr cwd 口径：deliver 带 repo 用 repo，不带落兜底目录（绝不进程 cwd）", async () => {
  const { adapter, dir, cleanup, repoDir } = makeHerdrAdapter({ workMs: 200 })
  try {
    const out = await adapter.deliver({ name: "带仓会话", prompt: "开场", repo: repoDir })
    for (let i = 0; i < 40; i++) {
      if (adapter.driver.resolve(out.convId)?.paneId) break
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(adapter.driver.resolve(out.convId).cwd, repoDir)

    // 不带 repo：落 zcode.fallbackDir（测试里指 tmp），绝不落 foreman 进程的 process.cwd()
    const out2 = await adapter.deliver({ name: "兜底会话", prompt: "开场" })
    for (let i = 0; i < 40; i++) {
      if (adapter.driver.resolve(out2.convId)?.paneId) break
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(adapter.driver.resolve(out2.convId).cwd, path.join(dir, "no-project"))
    assert.notEqual(adapter.driver.resolve(out2.convId).cwd, process.cwd())
  } finally {
    cleanup()
  }
})

test("herdr 显式 repo 校验（工单 #11）：目录存在且是 git 仓库才开，否则拒开", async () => {
  const { adapter, dir, cleanup } = makeHerdrAdapter({ workMs: 200 })
  try {
    // 不存在的目录：不自动建，直接拒
    const missing = path.join(dir, "不存在的仓库")
    await assert.rejects(
      () => adapter.driver.open({ name: "坏路径", repo: missing, prompt: "x" }),
      /不是可用的 git 工作区.*不自动创建.*ws add/,
    )
    assert.ok(!fs.existsSync(missing), "校验失败不该把目录建出来")
    // 普通非仓库目录：同样拒
    const plain = path.join(dir, "plain")
    fs.mkdirSync(plain)
    await assert.rejects(
      () => adapter.driver.open({ name: "非仓库", repo: plain, prompt: "x" }),
      /不是可用的 git 工作区/,
    )
  } finally {
    cleanup()
  }
})

test("herdr stop：给 working 的 pane 发 escape 打断", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 60000 })
  try {
    const out = await adapter.deliver({ name: "长任务", prompt: "慢慢干" })
    // 等 pane 建好、prompt 提交进 fake（working）
    for (let i = 0; i < 40; i++) {
      const e = adapter.driver.resolve(out.convId)
      if (e?.paneId) break
      await new Promise((r) => setTimeout(r, 250))
    }
    const stopped = adapter.driver.stop(out.convId)
    assert.equal(stopped.ok, true)
    await adapter.driver.waitFinished(out.convId, { timeoutMs: 15000, pollMs: 200 })
    assert.equal((await adapter.status(out.convId)).finished, true)
  } finally {
    cleanup()
  }
})

test("livePaneIds：herdr agent list 里还注册着的 pane 集合", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 200 })
  try {
    await adapter.openExecution({ name: "活着的会话", prompt: "x" })
    const entry = adapter.driver.resolve("活着的会话")
    const live = await adapter.livePaneIds()
    assert.equal(live.has(entry.paneId), true, "已注册 agent 的 pane 在存活集合里")
    assert.equal(live.has("wNOPE:p1"), false, "没注册过的 pane 不在")
  } finally {
    cleanup()
  }
})

test("herdr start（doctor 探活）：版本/server/runtime/插件四项全过", async () => {
  const { adapter, cleanup } = makeHerdrAdapter()
  try {
    const started = await adapter.driver.start()
    assert.equal(started.ok, true)
    assert.match(started.version, /herdr 0\.9\.5/)
    assert.match(started.version, /zcode-runtime 0\.18\.0-fake/)
  } finally {
    cleanup()
  }
})

test("herdr archive：关 workspace 清账本，幂等", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 200 })
  try {
    const out = await adapter.openExecution({ name: "归档我", prompt: "x" })
    assert.equal((await adapter.archive("归档我")).ok, true)
    await assert.rejects(adapter.status("归档我"), /账本里没有会话/)
    await assert.rejects(adapter.status(out.convId), /账本里没有会话/)
    assert.equal((await adapter.archive("归档我")).ok, true, "幂等")
    assert.deepEqual(await adapter.runningMap(), {})
  } finally {
    cleanup()
  }
})

test("herdr 未知目标与旧账本条目：报缺失；无 paneId 的旧条目 info 可读", async () => {
  const { adapter, cleanup, dir } = makeHerdrAdapter()
  try {
    await assert.rejects(adapter.status("从没派过"), /账本里没有会话/)
    // 旧账本条目（无 paneId）在 herdr 驱动下不可续说，但 info/status 可读
    const legacyFile = path.join(dir, "zcode-sessions.json")
    fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, sessions: { legacy: { key: "legacy", name: "legacy", sessionId: "sess_old", convId: "sess_old", status: "done", lastReply: "旧回复" } }, aliases: { legacy: "legacy" } }))
    fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, sessions: { legacy: { key: "legacy", name: "legacy", sessionId: "sess_old", convId: "sess_old", status: "done", lastReply: "旧回复" } }, aliases: { legacy: "legacy" } }))
    const legacy = new ZcodeSessionAdapter({
      cfg: {
        stateFile: path.join(dir, "state.json"),
        zcode: { ledger: legacyFile },
        herdr: { bin: `node ${HERDR_FAKE}` },
      },
      log: () => {},
    })
    const info = await legacy.info("legacy")
    assert.equal(info.running, false)
    assert.match(info.lastReply, /旧回复/)
  } finally {
    cleanup()
  }
})

test("账本 targetForResume：旧 convId/伪 id 自动改跟同名最新一代（轮换 -1→-2 不再打在死 pane 上）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-zledger-"))
  try {
    const led = new ZcodeLedger(path.join(dir, "zcode-sessions.json"), () => {})
    led.put({ key: "zcode-会话A-1", name: "会话A", convId: "wA:p1", status: "done", updatedAt: 1000 })
    led.put({ key: "zcode-会话A-2", name: "会话A", convId: "wA2:p1", status: "done", updatedAt: 2000 })
    led.put({ key: "zcode-会话B-1", name: "会话B", convId: "wB:p1", status: "done", updatedAt: 500 })
    assert.equal(led.targetForResume("wA:p1").key, "zcode-会话A-2", "旧 convId 解析改跟最新一代")
    assert.equal(led.targetForResume("会话A").key, "zcode-会话A-2", "名字解析也取最新")
    assert.equal(led.targetForResume("wB:p1").key, "zcode-会话B-1", "无同名的照旧")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("配置：agent 只认 noop/dws/zcode，默认 noop，写错兜底 noop；zcode 段默认齐", () => {
  assert.equal(loadConfig(tmpConfig({ repos: [{ repo: "a/b", dir: "/tmp", base: "sit" }] })).agent, "noop")
  assert.equal(loadConfig(tmpConfig({ agent: "zcode" })).agent, "zcode")
  assert.equal(loadConfig(tmpConfig({ agent: "dws" })).agent, "dws")
  assert.equal(loadConfig(tmpConfig({ agent: "noop" })).agent, "noop")
  assert.equal(loadConfig(tmpConfig({ agent: "豆包" })).agent, "noop")
  const cfg = loadConfig(tmpConfig({ agent: "zcode" }))
  assert.deepEqual(cfg.zcode, { bin: "", ledger: "", tuiBin: "", mode: "yolo", fallbackDir: "", socketPath: "", cleanEnv: false, idleExitSeconds: 120, routerIdleExitSeconds: 7200 })
  assert.equal(loadConfig(tmpConfig({ agent: "zcode", zcode: { idleExitSeconds: 0 } })).zcode.idleExitSeconds, 0, "0 = 关")
  assert.equal(loadConfig(tmpConfig({ agent: "zcode", zcode: { idleExitSeconds: "30" } })).zcode.idleExitSeconds, 30, "数字字符串归一")
  assert.throws(() => loadConfig(tmpConfig({ agent: "zcode", zcode: { idleExitSeconds: -1 } })), /idleExitSeconds/)
  assert.equal(loadConfig(tmpConfig({ agent: "zcode", zcode: { routerIdleExitSeconds: 7200 } })).zcode.routerIdleExitSeconds, 7200)
  assert.equal(loadConfig(tmpConfig({ agent: "zcode" })).zcode.routerIdleExitSeconds, 7200, "router 空闲退进程默认 2 小时")
  assert.throws(() => loadConfig(tmpConfig({ agent: "zcode", zcode: { routerIdleExitSeconds: -5 } })), /routerIdleExitSeconds/)
})

// ---- 活性上报（工单 #12）：exec 命令运行期间不再误报 idle ----

async function waitForTurnDone(adapter, convId, { max = 80 } = {}) {
  for (let i = 0; i < max; i++) {
    if (adapter.driver.resolve(convId)?.status === "done") return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return adapter.driver.resolve(convId)?.status === "done"
}

test("活性上报（工单 #12）：插件报 idle 但后台 exec 在跑时，不误报 idle", async () => {
  const { adapter, cleanup } = makeHerdrAdapter({ workMs: 300, bg: true })
  try {
    const out = await adapter.deliver({ name: "后台跑测试", prompt: "跑全量" })
    assert.ok(await waitForTurnDone(adapter, out.convId), "前置：turn 已结束（插件口径 idle）")
    const map = await adapter.driver.runningMap()
    assert.equal(map[out.convId].running, true, "屏幕有 in background → 报 running，不误报 idle")
    assert.equal(map[out.convId].execRunning, true)
    assert.equal((await adapter.status(out.convId)).reply.finished, false, "status 也不得报 finished")
  } finally {
    cleanup()
  }
})

test("活性上报（工单 #12）：turn 结束且无后台任务 → 照常 idle；pane working 覆盖账本 done", async () => {
  const { adapter, dir, cleanup } = makeHerdrAdapter({ workMs: 300 })
  try {
    const out = await adapter.deliver({ name: "正常收工", prompt: "干活" })
    assert.ok(await waitForTurnDone(adapter, out.convId))
    const map = await adapter.driver.runningMap()
    assert.equal(map[out.convId].running, false, "真空闲就是 idle，探活不误报 running")

    // pane 真值覆盖账本状态：账本已落 done，但 pane 又进 working（人工插手/后台任务唤起）→ running
    const stateFile = path.join(dir, "herdr-fake-state.json")
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
    const pane = Object.values(state.panes)[0]
    pane.status = "working"
    pane.workingSince = Date.now()
    pane.seq += 1
    fs.writeFileSync(stateFile, JSON.stringify(state))
    // 探活缓存里可能存了 false，working 走 pane 真值分支不受缓存影响
    const map2 = await adapter.driver.runningMap()
    assert.equal(map2[out.convId].running, true, "pane working 覆盖账本 done，活性以 pane 为准")
  } finally {
    cleanup()
  }
})

// ---- 会话收工后空闲退进程（保内存，2026-12-17 用户令）：2 分钟（可配）后退出 TUI 进程，
// 但 herdr workspace/pane 与账本条目保留，会话历史仍可读；后续消息来了原 pane --resume 重新拉起。

function waitPidGone(pid, { timeoutMs = 8000 } = {}) {
  const started = Date.now()
  return new Promise((resolve) => {
    const tick = () => {
      try {
        process.kill(pid, 0)
      } catch {
        return resolve(true)
      }
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(tick, 80)
    }
    tick()
  })
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("空闲退进程：收工满 idleExitSeconds 退 TUI 进程，账本与 herdr 工作区保留可读，续说 --resume 重新拉起", async () => {
  process.env.HERDR_FAKE_TUI_PROC = "1"
  const { adapter, dir, logs, cleanup } = makeHerdrAdapter({ workMs: 200, idleExitSeconds: 0.5 })
  try {
    await adapter.openExecution({ name: "退进程会话", prompt: "第一轮" })
    const entry = adapter.driver.resolve("退进程会话")
    const paneId = entry.paneId
    assert.equal(entry.status, "done")
    // 真机上 sessionId 由 zcode 会话库认领（假 runtime 不落库）：手填一个验 --resume 拼装
    entry.sessionId = "sess_fakeidle001"
    adapter.driver.ledger.put(entry)

    const stateFile = path.join(dir, "herdr-fake-state.json")
    const paneOf = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).panes[paneId]
    const pid0 = paneOf().tuiPid
    assert.ok(pid0 > 0, "HERDR_FAKE_TUI_PROC=1 时起了真子进程当 TUI")

    assert.equal(await waitPidGone(pid0), true, "收工满 idleExitSeconds 后 TUI 进程应被 SIGTERM 退出")
    // 账本条目/工作区还在，会话仍可读
    const after = adapter.driver.resolve("退进程会话")
    assert.equal(after.status, "done")
    assert.equal(after.tuiExited, true)
    assert.equal(adapter.driver.resolve(paneId).key, after.key, "账本条目保留（会话仍可按名字/paneId 查）")
    assert.match((await adapter.info("退进程会话")).lastReply, /reply\(第一轮\)/)
    assert.ok(paneOf(), "herdr workspace/pane 没关")
    assert.ok(logs.some((m) => /空闲 .*退 TUI 进程/.test(m)), "日志说明退了进程且账本/会话可读")

    // 续说：原 pane 里 --resume 重新拉起 TUI，然后照常投递这一轮
    const steered = await adapter.driver.send("退进程会话", "第二轮")
    assert.equal(steered.ok, true)
    assert.match(steered.response, /reply\(第二轮\)/)
    const pane = paneOf()
    assert.equal(pane.tuiLaunches, 2, "同一个 pane 重新拉起 TUI（不新开 workspace）")
    assert.match(pane.launchCmd, /--mode 'yolo' --resume 'sess_fakeidle001'$/)
    const again = adapter.driver.resolve(paneId)
    assert.equal(again.paneId, paneId, "还是同一个 pane")
    assert.equal(again.tuiExited, false)
    assert.match(again.lastReply, /reply\(第二轮\)/)
    assert.ok(logs.some((m) => /重新拉起 TUI 进程/.test(m)))
  } finally {
    cleanup()
    delete process.env.HERDR_FAKE_TUI_PROC
  }
})

test("空闲退进程：router 会话用 routerIdleExitSeconds（默认 2 小时），普通会话仍按 idleExitSeconds", async () => {
  process.env.HERDR_FAKE_TUI_PROC = "1"
  const { adapter, dir, logs, cleanup } = makeHerdrAdapter({ workMs: 150, idleExitSeconds: 0.3, routerIdleExitSeconds: 1.6 })
  try {
    // 普通会话：0.3s 后退进程
    await adapter.openExecution({ name: "普通会话", prompt: "第一轮" })
    const normal = adapter.driver.resolve("普通会话")
    const stateOf = () => JSON.parse(fs.readFileSync(path.join(dir, "herdr-fake-state.json"), "utf8")).panes
    const pidNormal = stateOf()[normal.paneId].tuiPid
    assert.equal(await waitPidGone(pidNormal, { timeoutMs: 4000 }), true, "普通会话按 0.3s 退进程")

    // router 会话：1.6s 内不退，到点才退（默认真机是 2 小时）
    await adapter.openExecution({ name: "foreman-router-20261217-000000Z", prompt: "巡检" })
    const router = adapter.driver.resolve("foreman-router-20261217-000000Z")
    const pidRouter = stateOf()[router.paneId].tuiPid
    assert.ok(pidRouter > 0)
    await new Promise((r) => setTimeout(r, 900))
    assert.equal(pidAlive(pidRouter), true, "router 会话 0.3s 时不许退（用 routerIdleExitSeconds）")
    assert.equal(await waitPidGone(pidRouter, { timeoutMs: 4000 }), true, "到 routerIdleExitSeconds 才退")
    assert.ok(logs.some((m) => /空闲 2s：退 TUI 进程/.test(m)) || logs.some((m) => /退 TUI 进程/.test(m)))
  } finally {
    cleanup()
    delete process.env.HERDR_FAKE_TUI_PROC
  }
})

test("重新拉起等真就绪：启动画面（旧屏页脚+正在启动）不算就绪，就绪前的 prompt 不被吞", async () => {
  process.env.HERDR_FAKE_TUI_PROC = "1"
  process.env.HERDR_FAKE_READY_DELAY_MS = "1800"
  const { adapter, dir, cleanup } = makeHerdrAdapter({ workMs: 200, idleExitSeconds: 0.4 })
  try {
    await adapter.openExecution({ name: "启动画面会话", prompt: "第一轮" })
    const entry = adapter.driver.resolve("启动画面会话")
    const pid0 = JSON.parse(fs.readFileSync(path.join(dir, "herdr-fake-state.json"), "utf8")).panes[entry.paneId].tuiPid
    assert.equal(await waitPidGone(pid0), true, "前置：空闲退进程生效")
    const t0 = Date.now()
    const r = await adapter.driver.send("启动画面会话", "第二轮")
    assert.equal(r.ok, true)
    assert.ok(Date.now() - t0 >= 1500, "必须等 TUI 真就绪才投递（启动画面不算就绪）")
    assert.match(r.response, /reply\(第二轮\)/)
    const pane = JSON.parse(fs.readFileSync(path.join(dir, "herdr-fake-state.json"), "utf8")).panes[entry.paneId]
    assert.deepEqual(pane.prompts, ["第二轮"], "第二轮 prompt 真投进 TUI（没在启动画面被吞）")
    assert.doesNotMatch(adapter.driver.resolve("启动画面会话").lastReply, /正在启动 ZCode/)
  } finally {
    delete process.env.HERDR_FAKE_TUI_PROC
    delete process.env.HERDR_FAKE_READY_DELAY_MS
    cleanup()
  }
})

test("空闲退进程：宽限内又来新轮（在跑）不退进程，新轮收工后重新计时再退", async () => {
  process.env.HERDR_FAKE_TUI_PROC = "1"
  const { adapter, dir, cleanup } = makeHerdrAdapter({ workMs: 1500, idleExitSeconds: 1.5 })
  try {
    await adapter.openExecution({ name: "宽限会话", prompt: "第一轮" })
    const entry = adapter.driver.resolve("宽限会话")
    const paneId = entry.paneId
    const stateFile = path.join(dir, "herdr-fake-state.json")
    const pid0 = JSON.parse(fs.readFileSync(stateFile, "utf8")).panes[paneId].tuiPid
    assert.ok(pid0 > 0)

    // 宽限内立刻续说：定时器取消/在跑守卫生效，第二轮跑着时不许退进程
    await adapter.driver.steer("宽限会话", "续说一轮")
    await new Promise((r) => setTimeout(r, 1000))
    assert.equal(pidAlive(pid0), true, "第二轮还在跑就不许退 TUI 进程")
    // 第二轮收工后重新计时，到点才退（新轮也回复到了）
    assert.equal(await waitPidGone(pid0, { timeoutMs: 12000 }), true, "第二轮收工满 idleExitSeconds 后才退")
    assert.match(adapter.driver.resolve("宽限会话").lastReply, /reply\(续说一轮\)/)
  } finally {
    cleanup()
    delete process.env.HERDR_FAKE_TUI_PROC
  }
})

test("空闲退进程：idleExitSeconds=0 关闭该行为，进程一直不退", async () => {
  process.env.HERDR_FAKE_TUI_PROC = "1"
  const { adapter, dir, logs, cleanup } = makeHerdrAdapter({ workMs: 150, idleExitSeconds: 0 })
  try {
    await adapter.openExecution({ name: "不退进程会话", prompt: "第一轮" })
    const entry = adapter.driver.resolve("不退进程会话")
    const pid0 = JSON.parse(fs.readFileSync(path.join(dir, "herdr-fake-state.json"), "utf8")).panes[entry.paneId].tuiPid
    await new Promise((r) => setTimeout(r, 900))
    assert.equal(pidAlive(pid0), true, "0 = 关：不退进程")
    assert.notEqual(adapter.driver.resolve("不退进程会话").tuiExited, true)
    assert.ok(!logs.some((m) => /退 TUI 进程/.test(m)))
  } finally {
    cleanup()
    delete process.env.HERDR_FAKE_TUI_PROC
  }
})
