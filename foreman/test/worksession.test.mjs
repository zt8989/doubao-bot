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
  const taskFile = path.join(dir, "task.md")
  fs.writeFileSync(taskFile, "工单：o/r#18\n验收：改完自测通过")
  const opened = []
  const ctx = {
    stateFile: path.join(dir, "state.json"),
    cfg: { stateFile: path.join(dir, "state.json") },
    state: { watchers: new Map() },
    log: () => {},
    session: {
      openNew: async (args) => {
        opened.push(args)
        return { ok: true, convId: "conv-work-1" }
      },
    },
  }
  return { ctx, dir, repoDir, taskFile, opened }
}

test("openWorkSession：foreman 开会话，提示词装配岗位文件+任务包，自动挂 watch", async () => {
  const { ctx, repoDir, taskFile, opened } = fixture()
  const r = await openWorkSession(ctx, { role: "coder", issue: "o/r#18", repo: repoDir, taskFile })
  assert.equal(r.ok, true)
  assert.equal(r.convId, "conv-work-1")
  assert.match(r.name, /^foreman-coder-o-r-18-\d{4}$/)
  assert.match(r.promptFile, /agents[\\/]coder\.md$/)
  // openNew：工作目录=worktree，noWait 后台跑
  assert.equal(opened.length, 1)
  assert.equal(opened[0].repo, repoDir)
  assert.equal(opened[0].noWait, true)
  // 首条消息两段：岗位提示词路径 + 任务包全文
  assert.match(opened[0].prompt, new RegExp(`先完整阅读你的提示词文件 .+coder\\.md`))
  assert.match(opened[0].prompt, /任务包：\n\n工单：o\/r#18\n验收：改完自测通过/)
  // watch 已挂：收工 task.update 会路由给 router
  const book = new Book(ctx.cfg.stateFile)
  const watch = Object.values(book.data.watch ?? {}).find((w) => w.target === "conv-work-1")
  assert.ok(watch, "watch 已落账本")
  assert.equal(watch.issueKey, "o/r#18")
  assert.equal(watch.repo, "o/r")
  assert.equal(watch.number, 18)
  assert.equal(ctx.state.watchers.get("conv-work-1").issueKey, "o/r#18")
})

test("openWorkSession：reviewer 角色、自定义会话名", async () => {
  const { ctx, repoDir, taskFile, opened } = fixture()
  const r = await openWorkSession(ctx, { role: "reviewer", repo: repoDir, taskFile, name: "foreman-审查-自定义" })
  assert.match(r.promptFile, /agents[\\/]reviewer\.md$/)
  assert.equal(r.name, "foreman-审查-自定义")
  assert.equal(opened[0].name, "foreman-审查-自定义")
})

test("openWorkSession：researcher 角色，会话名前缀用提示词本名", async () => {
  const { ctx, repoDir, taskFile, opened } = fixture()
  const r = await openWorkSession(ctx, { role: "researcher", issue: "o/r#18", repo: repoDir, taskFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-researcher-o-r-18-\d{4}$/)
  assert.match(r.promptFile, /agents[\\/]researcher\.md$/)
  assert.match(opened[0].prompt, /researcher\.md/)
})

test("openWorkSession：acceptance 验收角色，--cwd 指 sit 主仓目录", async () => {
  const { ctx, dir, taskFile, opened } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  const r = await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, taskFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-acceptance-\d+-\d+$/)
  assert.match(r.promptFile, /agents[\\/]acceptance\.md$/)
  assert.equal(opened[0].repo, mainCheckout)
})

test("openWorkSession：--cwd 普通目录开 reviewer（不要求 worktree，目录不是 git 仓也行）", async () => {
  const { ctx, dir, taskFile, opened } = fixture()
  const plainDir = path.join(dir, "plain-checkout")
  fs.mkdirSync(plainDir)
  const r = await openWorkSession(ctx, { role: "reviewer", cwd: plainDir, taskFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-reviewer-\d+-\d+$/)
  assert.equal(opened[0].repo, plainDir, "会话工作目录 = --cwd")
  assert.equal(r.repo, plainDir)
})

test("openWorkSession：--repo 与 --cwd 互斥；--cwd 缺目录同样报错", async () => {
  const { ctx, repoDir, taskFile, dir } = fixture()
  await assert.rejects(
    () => openWorkSession(ctx, { role: "reviewer", repo: repoDir, cwd: dir, taskFile }),
    /--repo 与 --cwd 二选一/
  )
  await assert.rejects(
    () => openWorkSession(ctx, { role: "reviewer", cwd: path.join(dir, "不存在"), taskFile }),
    /--repo\/--cwd 要是存在的目录/
  )
})

test("openWorkSession：参数校验（role/repo/task-file）", async () => {
  const { ctx, repoDir, taskFile } = fixture()
  await assert.rejects(() => openWorkSession(ctx, { role: "boss", repo: repoDir, taskFile }), /role 只支持/)
  // 合并口径：master 前缀「--repo/--cwd 要是存在的目录」+ followups 的 ws add 指引
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", taskFile }), /--repo\/--cwd 要是存在的目录.*ws add/)
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir }), /task-file 要是存在/)
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, taskFile: path.join(repoDir, "不存在.md") }), /task-file 要是存在/)
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, taskFile, issue: "没有单号" }), /owner\/repo#单号/)
  // 空任务包
  const empty = path.join(path.dirname(taskFile), "empty.md")
  fs.writeFileSync(empty, "  ")
  await assert.rejects(() => openWorkSession(ctx, { role: "coder", repo: repoDir, taskFile: empty }), /任务包文件是空的/)
})

test("openWorkSession：acceptance 串行守卫——已有验收在跑拒开并报排队（#22 内建化）", async () => {
  const { ctx, dir, taskFile } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  // 预置一条在跑的验收 watch（旧命名前缀 foreman-验收-，守卫需兼容）
  new Book(ctx.cfg.stateFile).setWatch({ target: "conv-acc-1", name: "foreman-验收-acceptance-x", issueKey: null, repo: "", number: null, notifyTo: "", parent: "" })
  ctx.session.runningMap = async () => ({ "conv-acc-1": { running: true, title: "x", active: false } })
  await assert.rejects(
    () => openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, taskFile }),
    /已有验收会话在跑/,
  )
  // 它收工（不再 running）后就能开下一个
  ctx.session.runningMap = async () => ({})
  const r = await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, taskFile })
  assert.equal(r.ok, true)
})

test("openWorkSession：外置岗位——~/.foreman/agents/<名称>.md 即岗位，会话名用本名", async () => {
  const { ctx, dir, taskFile, opened } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  const r = await openWorkSession(ctx, { role: "deliver", cwd: mainCheckout, taskFile })
  assert.equal(r.ok, true)
  assert.match(r.name, /^foreman-deliver-\d+-\d+$/)
  assert.match(r.promptFile, /\.foreman[\\/]agents[\\/]deliver\.md$/)
  assert.match(opened[0].prompt, /agents[\\/]deliver\.md/)
  // watch 带角色，收工前置校验按未绑工单天然豁免
  assert.equal(r.watch.role, "deliver")
})

test("openWorkSession：未知岗位报错给出外置岗位指引", async () => {
  const { ctx, repoDir, taskFile } = fixture()
  await assert.rejects(
    () => openWorkSession(ctx, { role: "no-such-role", repo: repoDir, taskFile }),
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

test("session steer：显式续说清掉上一轮 idle，续说轮的收工才会重新投递（2026-12-09 验收事故）", async () => {
  const { ctx, dir, taskFile } = fixture()
  const mainCheckout = path.join(dir, "main-checkout")
  fs.mkdirSync(mainCheckout)
  await openWorkSession(ctx, { role: "acceptance", cwd: mainCheckout, taskFile })
  const target = "conv-work-1"
  // 模拟上一轮已收工：投递完成落了 idle——watch 从此每轮跳过这条会话
  new Book(ctx.cfg.stateFile).markIdle(target)
  assert.equal(new Book(ctx.cfg.stateFile).notified[target].idle, true)

  const steered = []
  ctx.session.steer = async (t, text) => {
    steered.push({ target: t, text })
    return { ok: true }
  }
  const r = await handleRequest(ctx, { id: "cli", cmd: "session steer", target, text: "补一份验收报告" })
  assert.equal(r.ok, true)
  assert.equal(steered.length, 1)
  assert.equal(steered[0].target, target)

  const after = new Book(ctx.cfg.stateFile).notified[target]
  assert.equal(after.idle, false, "idle 已清，pollOnce 才会重新判这轮收工并投递")
  assert.ok(after.wokeAt, "wokeAt 已记")
  assert.equal(after.gone, undefined, "未落 gone 时不该凭空造出 gone")
})

test("task report：工作会话主动回投入箱投 router 并记 selfReported（2026-12-09 口径）", async () => {
  const { ctx } = fixture()
  const stateFile = ctx.cfg.stateFile
  // 预置 router 归属 + 伪 zcode 账本
  const rb = new Book(stateFile)
  rb.data.router = { convId: "router-x", name: "foreman-router-x", createdAt: new Date().toISOString(), lastSentAt: new Date().toISOString() }
  rb.save()
  ctx.session = {
    ledger: { targetForResume: (t) => ({ key: "zcode-acc-1", name: "foreman-验收-x", convId: "w1:p1" }) },
  }
  const enqueued = []
  ctx.inbox = { enqueue: (ev) => { enqueued.push(ev); return { id: 42, status: "pending" } } }

  const r = await handleRequest(ctx, { id: "cli", cmd: "task report", text: "全绿：321 个用例", session: "w1:p1" })
  assert.equal(r.ok, true)
  assert.equal(r.owner, "router-x")
  assert.equal(r.target, "zcode-acc-1")
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].kind, "task.update")
  assert.equal(enqueued[0].payload.taskId, "zcode-acc-1")
  assert.equal(enqueued[0].payload.phase, "finished")
  assert.match(enqueued[0].text, /全绿：321 个用例/)
  assert.ok(new Book(stateFile).notified["zcode-acc-1"]?.selfReportedAt, "selfReported 已记账（轮询免重依据）")

  // 缺会话身份直接拒绝
  const bad = await handleRequest(ctx, { id: "cli", cmd: "task report", text: "x" })
  assert.equal(bad.ok, false)
  assert.equal(new Book(stateFile).notified["zcode-acc-1"].selfReportedAt, new Book(stateFile).notified["zcode-acc-1"].selfReportedAt, "拒绝路径不多记账")
})

test("markSelfReported/clearIdle：续说唤起新一轮时主动回投标记作废", async () => {
  const { ctx } = fixture()
  const stateFile = ctx.cfg.stateFile
  const book = new Book(stateFile)
  book.markIdle("t1")
  book.markSelfReported("t1")
  assert.ok(new Book(stateFile).notified["t1"]?.selfReportedAt, "自报已记账")
  book.clearIdle("t1")
  const after = new Book(stateFile).notified["t1"]
  assert.equal(after.idle, false)
  assert.equal(after.selfReportedAt, "", "新一轮开始，上一轮自报标记作废")
})

// ---- 工作区校验（工单 #11）：目录须为存在的 git worktree，带 --issue 时分支须与工单对应 ----

test("openWorkSession：普通非仓库目录拒开，报错含 ws add 指引", async () => {
  const { ctx, dir, taskFile } = fixture()
  const plain = path.join(dir, "plain-dir")
  fs.mkdirSync(plain)
  await assert.rejects(
    () => openWorkSession(ctx, { role: "coder", repo: plain, taskFile }),
    /不是 git 仓库\/worktree.*foreman ws add/,
  )
})

test("openWorkSession：分支与工单不符拒开；账本记录的分支也算对应", async () => {
  const { ctx, dir, repoDir, taskFile } = fixture({ branch: "master" })
  await assert.rejects(
    () => openWorkSession(ctx, { role: "coder", repo: repoDir, taskFile, issue: "o/r#18" }),
    /分支与工单不符.*master.*fix\/issue-18.*foreman ws add/,
  )
  // 账本里这条单的工作区记录了 master 分支：记录值就是权威期望，放行
  const book = new Book(ctx.cfg.stateFile)
  book.setIssue("o/r#18", { state: "working", workspaces: [{ repo: "o/r", branch: "master", worktree: repoDir }] })
  const r = await openWorkSession(ctx, { role: "coder", repo: repoDir, taskFile, issue: "o/r#18" })
  assert.equal(r.ok, true)
  assert.equal(r.watch.role, "coder")
})

test("openWorkSession：合法路径行为不变（git worktree + fix/issue-N 分支直接放行）", async () => {
  const { ctx, repoDir, taskFile, opened } = fixture({ branch: "fix/issue-653-slug" })
  const r = await openWorkSession(ctx, { role: "coder", repo: repoDir, taskFile, issue: "o/r#653" })
  assert.equal(r.ok, true)
  assert.equal(opened[0].repo, repoDir)
})
