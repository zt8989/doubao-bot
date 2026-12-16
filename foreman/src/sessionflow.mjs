// 工作会话：session open 的开会话实现 + 编排会话账本读取的小工具。
// （工单/PR 编排链路已随 gitea 集成移除，这里只保留与本机会话相关的部分。）
import fs from "node:fs"
import path from "node:path"
import { Book } from "./book.mjs"
import { builtinAgentPromptPath as builtinPromptPath } from "./builtin-prompts.mjs"
import { expandHome } from "./util.mjs"

// 开关：只有显式 sessionFlow.enabled === true 才走会话中心（loadConfig 的默认值是 true；
// 测试与老调用手搓 cfg 时没有这一段，行为不变）。
export function sessionFlowEnabled(cfg) {
  return cfg?.sessionFlow?.enabled === true
}

// 顶层全局编排只保留给手工 `foreman orch start` 的兼容入口；自动流程不再使用它。
export function orchestratorTarget(book) {
  return String(book?.data?.orchestrator?.convId ?? "").trim()
}

export function orchestratorInfo(book) {
  return { ...(book?.data?.orchestrator ?? { convId: "", name: "", at: "" }) }
}

export async function openWorkSession(ctx, req = {}) {
  const role = String(req.role ?? "coder").trim()
  // 岗位解析即校验（2026-12-10 起）：内置四岗随代码走；~/.foreman/agents/<role>.md 为外置岗位，
  // 扔一个 名称.md 进去就是新岗位，解析现读、服务免重启。解析失败在这里就抛，不开会话。
  const promptFile = builtinPromptPath(role)
  const repoFlag = expandHome(String(req.repo ?? "").trim())
  const cwdFlag = expandHome(String(req.cwd ?? "").trim())
  const taskFile = expandHome(String(req.taskFile ?? "").trim())
  if (repoFlag && cwdFlag) throw new Error("--repo 与 --cwd 二选一：worktree 用 --repo，普通目录（reviewer/researcher/acceptance 用现成目录）用 --cwd")
  const repoDir = cwdFlag || repoFlag
  if (!repoDir || !fs.existsSync(repoDir)) throw new Error(`--repo/--cwd 要是存在的目录：${repoDir || "（缺）"}。worktree 场景把已建好的 worktree 绝对路径传给 session open`)
  if (!taskFile || !fs.existsSync(taskFile)) throw new Error(`task-file 要是存在的任务包文件：${taskFile || "（缺）"}`)
  // 工作区校验（工单 #11）：--repo 必须是真实 git worktree/仓库。
  // 在开会话之前把关：空目录/错分支的会话只会让编码智能体在错误的地方开工。
  // --cwd 不在此列：reviewer/researcher/acceptance 用现成普通目录（--cwd 口径），不必是 git 仓。
  if (repoFlag && !fs.existsSync(path.join(repoDir, ".git"))) {
    throw new Error(`repo 不是 git 仓库/worktree（缺 .git）：${repoDir}。把已建好的 worktree 绝对路径传给 session open`)
  }
  // 关联 task（可选，2026-12-11 用户令：--task 不是必要条件）：给了就必须已存在
  // （正交：先 foreman task new --memo "<Goal>"，session open 只做关联）；不给就是无主会话。
  const taskName = String(req.task ?? "").trim()
  if (taskName) {
    if (typeof ctx.tasks?.get !== "function") {
      throw new Error("task 账本不可用（ctx.tasks 缺失），无法关联 task")
    }
    if (!ctx.tasks.get(taskName)) {
      throw new Error(`task 不存在：${taskName}。先 foreman task new ${taskName} --memo "<Goal>" 创建，再 session open --task ${taskName} 关联`)
    }
  }

  const { session } = ctx
  if (typeof session?.openNew !== "function") {
    throw Object.assign(new Error("会话适配器没有 openNew，起不了工作会话"), { code: "no-session-adapter" })
  }

  const taskPackage = fs.readFileSync(taskFile, "utf8").trim()
  if (!taskPackage) throw new Error(`任务包文件是空的：${taskFile}`)
  const slug = taskName ? taskName.replace(/[^\w.-]+/g, "-") : String(Date.now())
  const pad = (n) => String(n).padStart(2, "0")
  const at = new Date()
  const stamp = `${pad(at.getHours())}${pad(at.getMinutes())}`
  // 会话名用提示词本名（role），不做中文动词映射（2026-12-10 用户拍板）：
  // foreman-coder-…、foreman-deliver-…，岗位即 ~/.foreman/agents/ 下的 名称.md，无白名单。
  const name = String(req.name ?? "").trim() || `foreman-${role}-${slug}-${stamp}`

  // 验收串行守卫（2026-12-09 规矩内建化，此前只靠路由自觉）：全量测试同一时刻只跑一个。
  // 已有验收会话在跑（名字 foreman-验收- 旧前缀 / foreman-acceptance- 新前缀 + 载体侧 running）
  // 就拒开并报排队位，
  // 它收工的 task.update 会到路由，届时再派下一个——顺序仍由路由维护，foreman 只守闸。
  if (role === "acceptance" && typeof session.runningMap === "function") {
    const running = await session.runningMap().catch(() => ({}))
    const isAcceptanceName = (n) => /^foreman-(验收|acceptance)-/.test(String(n ?? ""))
    const liveAcceptance = (new Book(ctx.cfg.stateFile).watch ?? []).filter((w) => isAcceptanceName(w?.name) && running?.[String(w?.target ?? "")]?.running)
    if (liveAcceptance.length) {
      const first = liveAcceptance[0]
      throw new Error(`已有验收会话在跑：${first.name}（${first.target}）。验收全量同一时刻只跑一个，本次排队第 ${liveAcceptance.length}；等它收工的 task.update 到了再派。`)
    }
  }

  const prompt = [
    `先完整阅读你的提示词文件 ${promptFile}，严格遵照执行。`,
    `任务包：\n\n${taskPackage}`,
  ].join("\n\n")

  // --cwd 普通目录告知驱动跳过 git 工作区校验（plainCwd）：--repo 工作会话仍层层把关。
  const out = await session.openNew({ name, prompt, noWait: true, repo: repoDir, plainCwd: Boolean(cwdFlag), cleanEnv: req.cleanEnv === true })
  const convId = String(out?.convId ?? "").trim()
  if (!convId) throw new Error("工作会话已开但没有 convId")

  // 自动挂 watch：收工即 task.update（含最终回复原文）投给 router（taskOwner 回落 router），不轮询等待。
  // role 记进监听：收工前置校验按它豁免 reviewer（不开 PR）。
  // 上报口径（2026-12-11 用户令）：结论一律进 Inbox，投给 session open 的发起方；定时轮询兜底。
  // 发起方身份由 CLI 从自己的 HERDR_PANE_ID 带进 req.notifyTo，这里解析成账本 key；
  // 解析不到（服务内部调用）就留空回落 router。显式 --notify 永远优先。
  let notifyTo = String(req.notifyTo ?? "").trim()
  if (notifyTo) {
    try {
      const ledger0 = ctx.session?.ledger ?? ctx.session?.driver?.ledger ?? null
      const opener = ledger0?.targetForResume?.(notifyTo) ?? null
      if (opener?.key) notifyTo = String(opener.key)
    } catch {}
  }
  const book = new Book(ctx.cfg.stateFile)
  const saved = book.setWatch({
    target: convId,
    name,
    issueKey: null,
    repo: "",
    number: null,
    notifyTo,
    parent: "",
    role,
  })
  if (ctx.state?.watchers) ctx.state.watchers.set(convId, { ...saved, source: "work" })
  // 会话自动挂进关联的 task（agent 维度）
  if (typeof ctx.tasks?.bind === "function") {
    try {
      const t = ctx.tasks.bind(taskName, { agent: name })
      ctx.log?.("task " + taskName + " 已挂 agent：" + name + "（现 " + t.agents.length + " 个）")
    } catch (e) {
      ctx.log?.("task bind 失败（不影响会话）：" + (e?.message ?? e))
    }
  }
  ctx.log?.(`工作会话已开（${role}）：${name} → ${convId}（已挂 watch，收工结论 → ${notifyTo || "router"}）`)
  return { ok: true, convId, name, role, promptFile, taskFile: taskFile, repo: repoDir, task: taskName, watch: saved }
}
