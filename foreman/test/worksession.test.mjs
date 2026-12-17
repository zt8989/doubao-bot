// foreman 亲自开编码/审查工作会话（router 编排协议 v2，替代 CreateSession）。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execSync } from "node:child_process"
import { openWorkSession } from "../src/sessionflow.mjs"
import { handleRequest } from "../src/service.mjs"
import { Book } from "../src/book.mjs"

function fixture({ branch = "fix/issue-18" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-worksession-"))
  const repoDir = path.join(dir, "worktree")
  // 工作区校验（工单 #11）要求真实 git worktree：初始化一个，分支按用例给。
  fs.mkdirSync(repoDir)
  execSync(`git init -q -b ${branch}`, { cwd: repoDir })
  const promptFile = path.join(dir, "prompt.md")
  fs.writeFileSync(promptFile, "工单：o/r#18\n验收：改完自测通过")
  const opened = []
  const ctx = {
    stateFile: path.join(dir, "state.json"),
      taskUpdateBatchMs: 0,
    cfg: { stateFile: path.join(dir, "state.json"), taskUpdateBatchMs: 0 },
    state: { watchers: new Map() },
    log: () => {},
    session: {
      openNew: async (args) => {
        opened.push(args)
        return { ok: true, convId: "conv-work-1" }
      },
    },
  }
  return { ctx, dir, repoDir, promptFile, opened }
}

test("openWorkSession：foreman 开会话，岗位提示词全文在前 + 用户 prompt 在后，自动挂 watch", async () => {
  const { ctx, repoDir, promptFile, opened } = fixture()
  const r = await openWorkSession(ctx, { role: "coder", repo: repoDir, promptFile })
  assert.equal(r.ok, true)
  assert.equal(r.convId, "conv-work-1")
  assert.match(r.name, /^foreman-coder-\d+-\d{4}$/)
  assert.match(r.promptFile, /agents[\\/]coder\.md$/)
  // openNew：工作目录=worktree，noWait 后台跑
  assert.equal(opened.length, 1)
  assert.equal(opened[0].repo, repoDir)
  assert.equal(opened[0].noWait, true)
  // 首条消息：岗位提示词全文放在最前，后面接用户 prompt（不再插「先读文件」指令 / 任务包前缀）
  const roleText = fs.readFileSync(r.promptFile, "utf8").trim()
  assert.ok(opened[0].prompt.startsWith(roleText), "岗位提示词全文在最前")
  assert.ok(opened[0].prompt.endsWith("工单：o/r#18\n验收：改完自测通过"), "用户 prompt 接在后面")
  assert.doesNotMatch(opened[0].prompt, /先完整阅读你的提示词文件|任务包：/)
  // watch 已挂：收工 task.update 会路由给 router
  const book = new Book(ctx.cfg.stateFile)
  const watch = Object.values(book.data.watch ?? {}).find((w) => w.target === "conv-work-1")
  assert.ok(watch, "watch 已落账本")
  assert.equal(watch.issueKey, null, "工作会话 watch 不挂工单")
})

test("openWorkSession：reviewer 角色、自定义会话名", async () => {
  const { ctx, repoDir, promptFile, opened } = fixture()
  const r = await openWorkSession(ctx, { role: "reviewer", repo: repoDir, promptFile, name: "foreman-审查-自定义" })
  assert.match(r.promptFile, /agents[\\/]reviewer\.md$/)
  assert.equal(r.name, "foreman-审查-自定义")
  assert.equal(opened[0].name, "foreman-审查-自定义")
})

test("openWorkSession：researcher 角色，会话名前缀用提示词本名", async () => {
  const { ctx, repoDir, promptFile, opened } = fixture()
  const r = await openWorkSession(ctx, { role: "researcher", repo: repoDir, promptFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-researcher-\d+-\d{4}$/)
  assert.match(r.promptFile, /agents[\\/]researcher\.md$/)
  assert.ok(opened[0].prompt.startsWith(fs.readFileSync(r.promptFile, "utf8").trim()), "岗位提示词全文在最前")
})

test("openWorkSession：acceptance 验收角色，--cwd 指 sit 主仓目录", async () => {
  const { ctx, dir, promptFile, opened } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  const r = await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, promptFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-acceptance-\d+-\d+$/)
  assert.match(r.promptFile, /agents[\\/]acceptance\.md$/)
  assert.equal(opened[0].repo, mainCheckout)
})

test("openWorkSession：--cwd 普通目录开 reviewer（不要求 worktree，目录不是 git 仓也行）", async () => {
  const { ctx, dir, promptFile, opened } = fixture()
  const plainDir = path.join(dir, "plain-checkout")
  fs.mkdirSync(plainDir)
  const r = await openWorkSession(ctx, { role: "reviewer", cwd: plainDir, promptFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-reviewer-\d+-\d+$/)
  assert.equal(opened[0].repo, plainDir, "会话工作目录 = --cwd")
  assert.equal(r.repo, plainDir)
})

test("openWorkSession：--repo 与 --cwd 互斥；--cwd 缺目录同样报错", async () => {
  const { ctx, repoDir, promptFile, dir } = fixture()
  await assert.rejects(
    () => openWorkSession(ctx, { role: "reviewer", repo: repoDir, cwd: dir, promptFile }),
    /--repo 与 --cwd 二选一/
  )
  await assert.rejects(
    () => openWorkSession(ctx, { role: "reviewer", cwd: path.join(dir, "不存在"), promptFile }),
    /--repo\/--cwd 要是存在的目录/
  )
})

test("openWorkSession：参数校验（role/repo/prompt）", async () => {
  const { ctx, repoDir, promptFile } = fixture()
  await assert.rejects(() => openWorkSession(ctx, { role: "boss", repo: repoDir, promptFile }), /岗位提示词缺失/)
  // 合并口径：「--repo/--cwd 要是存在的目录」提示把 worktree 绝对路径传进来
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", promptFile }), /--repo\/--cwd 要是存在的目录.*worktree/)
  // 首条消息必选其一：--prompt <文本> 或 --prompt-file <文件>
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir }), /需要 --prompt .* 或 --prompt-file/)
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, prompt: "x", promptFile }), /二选一/)
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, promptFile: path.join(repoDir, "不存在.md") }), /--prompt-file 要是存在/)
  const empty = path.join(path.dirname(promptFile), "empty.md")
  fs.writeFileSync(empty, "  ")
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, promptFile: empty }), /--prompt-file 文件是空的/)
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, prompt: "   " }), /需要 --prompt .* 或 --prompt-file/)
})

test("openWorkSession：--prompt 文本直传；--role 可选（不给就不带岗位提示词，名默认 session）", async () => {
  const { ctx, repoDir, opened } = fixture()
  const r = await openWorkSession(ctx, { repo: repoDir, prompt: "只发一段文本" })
  assert.equal(r.ok, true)
  assert.equal(r.role, "")
  assert.equal(r.promptFile, "")
  assert.equal(r.promptSource, "text")
  assert.match(r.name, /^foreman-session-\d+-\d{4}$/)
  assert.equal(opened[0].prompt, "只发一段文本", "无 role 时 prompt 就是文本本身，不注任何提示词")

  const r2 = await openWorkSession(ctx, { role: "coder", repo: repoDir, prompt: "带岗位的文本" })
  const roleText = fs.readFileSync(r2.promptFile, "utf8").trim()
  assert.equal(opened[1].prompt, `${roleText}\n\n带岗位的文本`)
  assert.equal(r2.promptSource, "text")

  const f2 = fixture()
  const r3 = await openWorkSession(f2.ctx, { repo: f2.repoDir, promptFile: f2.promptFile, name: "自定义无岗位" })
  assert.equal(r3.name, "自定义无岗位")
  assert.equal(r3.promptSource, "file")
  assert.equal(f2.opened[0].prompt, "工单：o/r#18\n验收：改完自测通过", "无 role 时 prompt-file 正文就是首条消息")
})

test("openWorkSession：acceptance 串行守卫——已有验收在跑拒开并报排队（#22 内建化）", async () => {
  const { ctx, dir, promptFile } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  // 预置一条在跑的验收 watch（旧命名前缀 foreman-验收-，守卫需兼容）
  new Book(ctx.cfg.stateFile).setWatch({ target: "conv-acc-1", name: "foreman-验收-acceptance-x", issueKey: null, repo: "", number: null, notifyTo: "", parent: "" })
  ctx.session.runningMap = async () => ({ "conv-acc-1": { running: true, title: "x", active: false } })
  await assert.rejects(
    () => openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, promptFile }),
    /已有验收会话在跑/,
  )
  // 它收工（不再 running）后就能开下一个
  ctx.session.runningMap = async () => ({})
  const r = await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, promptFile })
  assert.equal(r.ok, true)
})

test("openWorkSession：外置岗位——~/.foreman/agents/<名称>.md 即岗位，会话名用本名", async () => {
  const { ctx, dir, promptFile, opened } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  const r = await openWorkSession(ctx, { role: "deliver", cwd: mainCheckout, promptFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-deliver-\d+-\d+$/)
  assert.match(r.promptFile, /\.foreman[\\/]agents[\\/]deliver\.md$/)
  assert.ok(opened[0].prompt.startsWith(fs.readFileSync(r.promptFile, "utf8").trim()), "岗位提示词全文在最前")
  // watch 带角色，收工前置校验按未绑工单天然豁免
  assert.equal(r.watch.role, "deliver")
})

test("openWorkSession：未知岗位报错给出外置岗位指引", async () => {
  const { ctx, repoDir, promptFile } = fixture()
  await assert.rejects(
    () => openWorkSession(ctx, { role: "no-such-role", repo: repoDir, promptFile }),
    /\.foreman[\\/]agents/,
  )
})

test("session archive：命令面接 chat.archive，router 现役拒绝原样透传（#19）", async () => {
  const { ctx } = fixture()
  const archived = []
  ctx.chat = {
    archive: async ({ target, name }) => {
      if (target === "router-live") throw new Error("Router 当前会话不允许归档；要换新会话用 /clear，轮换后旧会话才能归档")
      archived.push({ target, name })
      return { ok: true, archived: target }
    },
  }
  const bad = await handleRequest(ctx, { id: "cli", cmd: "session archive", target: "" })
  assert.equal(bad.ok, false)
  const r = await handleRequest(ctx, { id: "cli", cmd: "session archive", target: "foreman-验收-x" })
  assert.equal(r.ok, true)
  assert.deepEqual(archived, [{ target: "foreman-验收-x", name: "foreman-验收-x" }])
  const refused = await handleRequest(ctx, { id: "cli", cmd: "session archive", target: "router-live" })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /不允许归档/)
})

test("session message：显式续说清掉上一轮 idle，续说轮的收工才会重新投递（2026-12-09 验收事故）", async () => {
  const { ctx, dir, promptFile } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, promptFile })
  const target = "conv-work-1"
  // 模拟上一轮已收工：投递完成落了 idle——watch 从此每轮跳过这条会话
  new Book(ctx.cfg.stateFile).markIdle(target)
  assert.equal(new Book(ctx.cfg.stateFile).notified[target].idle, true)

  const steered = []
  ctx.session.steer = async (t, text) => {
    steered.push({ target: t, text })
    return { ok: true }
  }
  // 缺省 mode = steer
  const r = await handleRequest(ctx, { id: "cli", cmd: "session message", target, text: "补一份验收报告" })
  assert.equal(r.ok, true)
  assert.equal(steered.length, 1)
  assert.equal(steered[0].target, target)

  const after = new Book(ctx.cfg.stateFile).notified[target]
  assert.equal(after.idle, false, "idle 已清，pollOnce 才会重新判这轮收工并投递")
  assert.ok(after.wokeAt, "wokeAt 已记")
  assert.equal(after.gone, undefined, "未落 gone 时不该凭空造出 gone")
})

test("session message --mode queue：走 queue 不走 steer；非法 mode 直接拒", async () => {
  const { ctx, dir, promptFile } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, promptFile })
  const target = "conv-work-1"
  new Book(ctx.cfg.stateFile).markIdle(target)
  const calls = []
  ctx.session.steer = async (t, text) => {
    calls.push({ fn: "steer", target: t, text })
    return { ok: true }
  }
  ctx.session.queue = async (t, text) => {
    calls.push({ fn: "queue", target: t, text })
    return { ok: true }
  }
  const r = await handleRequest(ctx, { id: "cli", cmd: "session message", target, text: "排到下一轮", mode: "queue" })
  assert.equal(r.ok, true)
  assert.deepEqual(calls, [{ fn: "queue", target, text: "排到下一轮" }])
  assert.equal(new Book(ctx.cfg.stateFile).notified[target].idle, false, "queue 也清 idle，收工才会重新投递")

  const bad = await handleRequest(ctx, { id: "cli", cmd: "session message", target, text: "x", mode: "notify" })
  assert.equal(bad.ok, false)
  assert.match(bad.message ?? "", /mode|steer\|queue/i)
  assert.equal(calls.length, 1, "非法 mode 不投递")
})

// ---- 工作区校验（工单 #11）：目录须为存在的 git worktree，带 --issue 时分支须与工单对应 ----

test("openWorkSession：普通非仓库目录拒开，报错含 ws add 指引", async () => {
  const { ctx, dir, promptFile } = fixture()
  const plain = path.join(dir, "plain-dir")
  fs.mkdirSync(plain)
  await assert.rejects(
    () => openWorkSession(ctx, { role: "coder", repo: plain, promptFile }),
    /不是 git 仓库\/worktree.*worktree 绝对路径/,
  )
})
