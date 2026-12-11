// 提示词与结果采集：编码会话负责非保护分支 push 与 PR；主智能体编排审查，人类/独立验收系统最终合并。
import fs from "node:fs"
import path from "node:path"
import { slugify } from "./util.mjs"
import { builtinPrompt } from "./builtin-prompts.mjs"

export const FINAL_REPLY_SPEC = `结束时直接给出最终回复，用自然语言写清三件事：
- 改了什么、提交与 PR 链接是什么；PR 未开成时写明原因；
- 跑过哪些测试及结果；跑不了就说明原因；
- 未能完成时，写清缺少的信息、阻塞原因或下一步建议。
主智能体只汇总交付与审查结果，不修改对抗审查结论；最终验收与合并由人类/独立验收系统决定。`

export const WORKER_SKILL_SPEC = `技能调用时机：
- 需要读取或核对工单、评论、标签或 PR 时调用 gitea 技能，只使用只读能力；
- 需要创建 PR 时调用 foreman 技能，只使用 pr open；不得调用 PR 合并能力；
- 需要与所属编排智能体或发起方会话沟通时用 foreman steer 续说（会话载体能力），只联系所属编排或发起方，不直接联系其他编码智能体。`

export const DECISION_SKILL_SPEC = `技能调用时机：
- 需要读取或核对工单、评论、标签或 PR 时调用 gitea 技能；确认可以编码后，只用它修改本单标签，其它工单字段与无关标签保持原样；
- 需要请用户决策时调用 foreman 技能，只使用 foreman send --type mail 发送邮件；编码完成后只用 pr open 创建 PR，不得调用 PR 合并能力；
- 需要与发起方会话沟通时用 foreman steer 续说（会话载体能力），不直接联系其他编码智能体。`

// 从原 checkout 而不是 worktree 读根目录约定：worktree 可能基于较旧基线，原工程约定以 repos[].dir 为准。
// 没有文件或空文件时不占提示词；文件存在但读失败要停止派单，不能悄悄丢掉工程约定。
export function originalAgentDocs(repos = []) {
  const sections = []
  for (const repo of repos) {
    const dir = String(repo?.dir ?? "").trim()
    if (!dir) continue
    const file = path.join(dir, "AGENTS.md")
    let content
    try {
      content = fs.readFileSync(file, "utf8")
    } catch (e) {
      if (e?.code === "ENOENT") continue
      throw new Error(`读原工程 AGENTS.md 失败：${file}（${e.message}）`)
    }
    if (!content.trim()) continue
    sections.push(`### ${String(repo?.repo ?? repo?.name ?? dir).trim()}\n源文件：${file}\n\n${content.trim()}`)
  }
  if (!sections.length) return ""
  return `原工程 AGENTS.md（按工程遵守；工作区内更深层目录的约定仍按目录层级适用）：\n\n${sections.join("\n\n")}`
}

export function withAgentDocs(text, docs = "") {
  const content = String(docs ?? "").trim()
  if (!content) return text
  return `${String(text ?? "").trim()}\n\n---\n\n${content}`
}

export function issueBranch(issue, title) {
  const hasCJK = /[\u3400-\u9fff]/.test(String(title ?? ""))
  const slug = hasCJK ? "" : slugify(title, 28)
  return `fix/issue-${issue.number}${slug ? "-" + slug : ""}`
}

// 一工程一工作区：workspaces 是这次派单实际建好的工作区（每个工程一条）。
// 老调用方只传 worktree/branch 时按单工程处理。
function normalizeWorkspaces({ repo, worktree, branch, base, workspaces } = {}) {
  const list = Array.isArray(workspaces) && workspaces.length ? workspaces : [{ repo, worktree, branch, base }]
  return list.filter((w) => w?.repo && (w?.worktree || w?.branch))
}

export function kickoff({ repo, issue, worktree, branch, base, workspaces, failedWorkspaces = [], attempt = 1, lastFailure = "" }) {
  const list = normalizeWorkspaces({ repo, worktree, branch, base, workspaces })
  const multi = list.length > 1
  const key = `${repo}#${issue.number}`
  const baseOf = (w) => w.base || base
  const rules = [
    `一工程一工作区：只在自己那条工作区里改（上面按工程列好了）；各仓库主 checkout 和其他目录保持原样。`,
    `要改的工程不在上面：停手，在最终回复里写清「缺工作区：<owner/name>」，工作区由外面补开。`,
    `使用派单给出的工作分支；需要创建时从对应的 origin/<base> 创建。只允许推送到派单指定的非保护工作分支，基线与保护分支保持原样。`,
    `改完就 commit，然后结束本轮：每个动过的工程分别 push 并开 PR，填写 PR 模板、关联工单并附测试结果；用 foreman pr open 建 PR，跨工程带 --issue-repo <工单所在仓库>。不合并 PR，关工单与最终验收由外部流程接手。`,
    `提交信息用中文，首行写 “fix(#${issue.number}): <一句话>”，正文写清改法与验证方式；工作区保持干净，手上有改动就一并提交。`,
    multi
      ? `改完必须自己在每个动过的工程里跑相关测试；某个工程跑不了就在最终回复里写清是哪个工程、为什么。`
      : `改完必须自己跑相关测试；跑不了就在最终回复里写清原因。`,
    `收到主智能体转来的审查意见后，按对抗审查意见修复，补跑测试并提交、推送，更新原 PR；不另开重复 PR。`,
  ]
  const lines = [
    `【工作会话 · ${key} · 第 ${attempt} 次】`,
    `工单键：${key}`,
    `工单链接：${issue.url || "（未提供）"}`,
    ``,
    `工单：#${issue.number} ${issue.title}`,
  ]
  lines.push(
    ``,
    `工单正文：`,
    (issue.body ?? "").trim() || "（正文为空，按标题理解）",
    ``,
    `一工程一工作区（本单 ${list.length} 个工程，各自一个工作区、互不共用）：`,
    ...list.flatMap((w, i) => [
      `${i + 1}. ${w.repo}`,
      `   工作区：${w.worktree}`,
      `   分支：${w.branch}（基线 origin/${baseOf(w)}）`,
    ])
  )
  if (failedWorkspaces.length) {
    lines.push(``, `这些工程的工作区没建成（要改就在最终回复里写清「缺工作区：<owner/name>」，工作区由外面补开）：`, ...failedWorkspaces.map((f) => `- ${f.repo}：${f.error}`))
  }
  if (lastFailure) lines.push(``, `上一次没成的反馈：${lastFailure}`)
  lines.push(``, `要求：`, ...rules.map((r, i) => `${i + 1}. ${r}`), ``, WORKER_SKILL_SPEC, ``, FINAL_REPLY_SPEC)
  return lines.join("\n")
}

// 「决策单」提示词：带 needs-info / needs-human / ready-for-human / wontfix / agent-blocked 这类标签的工单，
// 手动接单时先调研；确认可做后必须先切换到 ready-for-agent，再编码；不确定时可发邮件请用户决策。
// 这类单不登记监听、不绑编排会话：没有人在它跑完后接结果，所以结论必须在会话里写完整。
export function decisionKickoff({ repo, issue, base, workspaces = [], labels = [], attempt = 1 }) {
  const list = normalizeWorkspaces({ repo, base, workspaces })
  const key = `${repo}#${issue.number}`
  const lines = [
    `【决策会话 · ${repo} #${issue.number} · 第 ${attempt} 次】`,
    ``,
    `工单：#${issue.number} ${issue.title}`,
  ]
  if (issue.url) lines.push(`工单链接：${issue.url}`)
  lines.push(`工单键：${key}`)
  if (labels.length) lines.push(`当前标签：${labels.join("、")}`)
  lines.push(
    ``,
    `工单正文：`,
    (issue.body ?? "").trim() || "（正文为空，按标题理解）",
    ``,
    `这张单当前不是可直接编码状态。先调研，再决定是否编码；只有先把本单切换为 ready-for-agent，才能修改业务代码：`,
    `1. 先调用 gitea 技能读工单与评论，必要时翻代码，弄清目标、验收条件、改动范围和依赖。这一步只做调研，不改业务代码。`,
    `2. 信息不够、存在多种合理做法或方向不确定：保持工单标签和业务代码原状，写清调研结论、缺的信息、可选方案和你的推荐；可用 foreman send --type mail --to <已确认的用户邮箱> --subject "[待决策] ${key}" --body "<调研结论、待决策问题、可选方案和推荐>" 发邮件请用户决策，未得到决策前不进入编码。`,
    `3. 调研后确认确实能做、做法也明确：先调用 gitea 技能执行 issue-edit ${issue.number} --repo ${repo} --label-add ready-for-agent，并用 --label-remove 移除本单现有的 needs-info、needs-human、ready-for-human、wontfix、agent-blocked 状态标签；保留其它无关标签。重新读取工单，确认 ready-for-agent 已存在且 ready-for-human 已移除后，才能开始编码；标签切换或核验失败时停止编码并说明原因。`,
    `4. 标签核验通过后，在指定工作区里实现，改完自己跑相关测试并 commit，结束本轮；只允许推送到派单指定的非保护工作分支，并用 foreman pr open 创建 PR，填写 PR 模板、关联工单、附测试结果；不合并 PR，关工单与最终验收由外部流程接手。`,
    `5. 判断下来不该做（重复、已解决、方向不对）：说明理由并给出建议，工单状态与标签保持原状，由人工处理。`,
    `6. 这次没有人监听你跑完后的状态：调研结论、标签切换结果、疑问和建议都写在会话里，写清依据和下一步。`
  )
  if (list.length) {
    lines.push(
      ``,
      `工作区（一工程一个，各自独立，各仓库主 checkout 保持原样；只有完成第 3 步的标签切换与核验后才能在这里编码）：`,
      ...list.flatMap((w, i) => [
        `${i + 1}. ${w.repo}`,
        `   工作区：${w.worktree}`,
        `   分支：${w.branch}（基线 origin/${w.base || base}）`,
      ])
    )
  }
  lines.push(``, DECISION_SKILL_SPEC, ``, FINAL_REPLY_SPEC)
  return lines.join("\n")
}

export function resume({ issue, attempt, base = "", failure = "", repo = "", workspaces }) {  const list = normalizeWorkspaces({ repo, workspaces })
  const where = list.length
    ? `一个工程一个工作区：${list.map((w) => `${w.repo} → ${w.worktree}（${w.branch}）`).join("；")}`
    : "一工程一工作区：每个工程只在自己的工作区里改"
  return [
    `继续工单 #${issue.number}（第 ${attempt} 次尝试）。`,
    failure ? `上一次的问题：${failure}` : "上一次没有跑完，接着当前工作区状态继续，已完成的提交直接沿用。",
    `${where}。要改的工程还没有工作区：在最终回复里写清「缺工作区：<owner/name>」，改动落在指定工作区内。`,
    `按对抗审查意见修复；没有审查意见时接着当前工作区状态继续。改完就 commit、补跑测试，然后结束本轮。`,
    `只允许推送到派单指定的非保护工作分支；已有 PR 就 push 更新原 PR，没有 PR 就用 foreman pr open 创建并填写模板、关联工单、附测试结果；跨工程带 --issue-repo <工单所在仓库>。不合并 PR，关工单与最终验收由外部流程接手。`,
    ``,
    WORKER_SKILL_SPEC,
    ``,
    FINAL_REPLY_SPEC,
  ].join("\n")
}

export function handoff({ repo, issue, worktree, branch, workspaces }) {
  const list = normalizeWorkspaces({ repo, worktree, branch, workspaces })
  return [
    `（接续 foreman 的接单会话：${repo}${issue ? ` #${issue.number}` : ""}）`,
    issue ? `工单：${issue.title}` : "",
    `一工程一工作区（各改各的）：`,
    ...list.map((w) => `- ${w.repo} → ${w.worktree}（${w.branch}）`),
    `进展都在各工作区的提交里，先 git log / git status 看一眼再动手。`,
  ]
    .filter(Boolean)
    .join("\n")
}

// deliverPrompt：每次新建会话的首句 = 编排提示词（配置给了路径就读运行时副本，没给用内置的）
// + 产品 + 监控项目 + 触发原因 + 本次通知正文。
// 关键：这是**主智能体**提示词，实现与对抗审查都交给它直接创建的内部 sub agent，
// 不是「主提示词 + 去完成这张工单」——主智能体只编排，不亲手实现。
export function deliverPrompt({ fixed = "", projectDir = "", product = "", kind = "", text = "", running = null, maxRunning = null, lane = "" } = {}) {
  const laneName = lane === "merge" ? "merge" : "dispatch"
  const head = String(fixed ?? "").trim() || builtinPrompt(laneName).trim()
  const body = String(text ?? "").trim()
  const online = []
  if (product) online.push(`产品：${String(product).trim()}`)
  if (projectDir) online.push(`监控项目：${String(projectDir).trim()}`)
  if (kind) online.push(`触发：${String(kind).trim()}`)
  if (lane === "merge") online.push("通道：合并（1 并发，只管合 PR）")
  else if (lane === "dispatch" && Number.isFinite(running)) {
    online.push(`通道：内部 sub agent（主智能体直接创建编码与审查；当前在跑 ${running}）`)
  }
  return [
    head,
    "",
    "---",
    "",
    ...(online.length ? [...online, ""] : []),
    // 角色与三条路已经在编排提示词（上面的 MD）里写过了，这里只点一下入口，不再复述一遍。
    "按上面的主提示词做决定，实现交给内部编码 sub agent。",
    "下面是本次通知的上下文（只是决策输入，不是派给你的实现任务）：",
    "",
    body,
  ].join("\n")
}

// noticeSessionName：新建会话的名字（豆包侧边栏标题），带上投递类型与时间，便于复查。
export function noticeSessionName({ prefix = "foreman", kind = "", at = new Date() } = {}) {
  const d = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date()
  const p = (n) => String(n).padStart(2, "0")
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
  const label = String(kind ?? "").trim()
  const base = String(prefix ?? "foreman").trim() || "foreman"
  return label ? `${base}-${label}-${stamp}` : `${base}-${stamp}`
}

export function prBody({ issue, summary, tests, commits, stat, base = "" }) {
  return [
    `Closes #${issue.number}`,
    ``,
    `## Summary`,
    summary || "（会话未给出摘要）",
    ``,
    `## 提交与范围`,
    "```",
    commits || "（无）",
    "```",
    stat ? ["```", stat, "```"].join("\n") : "",
    ``,
    `## 自证`,
    tests ? `- 测试：${tests}` : "- 测试：会话未报告，人工复核",
    ``,
    `## Merge Danger`,
    `- 编码智能体只推送非保护工作分支并创建、更新 PR，不合并；保护分支由人类/独立验收系统在人工批准且 CI 通过后合并。`,
    ``,
    `## 验收判据`,
    `- [x] 工作区干净（无未提交改动）`,
    `- [x] 分支已推送、PR 已开（base ${base || "<base>"}）`,
    `- [ ] 人复核 diff 后决定是否合并`,
  ]
    .filter((l) => l !== "")
    .join("\n")
}

export function doneComment({ pr, tests, summary }) {
  return [
    `foreman 已接单完成：`,
    ``,
    `- PR：#${pr?.number ?? "?"}${pr?.url ? ` ${pr.url}` : ""}`,
    `- 摘要：${summary || "（无）"}`,
    tests ? `- 测试：${tests}` : "",
  ]
    .filter(Boolean)
    .join("\n")
}

export function holdComment({ status, note, question, worktree }) {
  const head = status === "need_decision" ? "这条单需要人拍板，先挂起：" : "这条单卡住了，先挂起："
  return [
    head,
    ``,
    question || note || "（会话没给出原因）",
    ``,
    `工作区留着：\`${worktree}\``,
    `人处理完后放回队列：\`foreman retry <仓库名> ${""}#<工单号>\``,
  ].join("\n")
}

// parseResult 只取最后一个 RESULT 块；兼容 ```json 包一层和裸 JSON。
export function parseResult(text) {
  const raw = String(text ?? "")
  const block = lastResultBlock(raw)
  if (block) {
    const parsed = tryJson(block)
    if (parsed) return normalizeParsed(parsed, raw, block)
  }
  const loose = tryJson(raw)
  if (loose && (Array.isArray(loose) || loose.status)) return normalizeParsed(loose, raw, JSON.stringify(loose))
  return { status: "none", raw, text: raw.trim() }
}

function lastResultBlock(raw) {
  const re = /<RESULT>([\s\S]*?)<\/RESULT>/gi
  let m
  let last = null
  while ((m = re.exec(raw))) last = m[1]
  return last
}

function tryJson(s) {
  let t = String(s).trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  const objectAt = t.indexOf("{")
  const arrayAt = t.indexOf("[")
  const start = objectAt < 0 ? arrayAt : arrayAt < 0 ? objectAt : Math.min(objectAt, arrayAt)
  if (start < 0) return null
  const end = t.lastIndexOf(t[start] === "[" ? "]" : "}")
  if (end < start) return null
  try {
    return JSON.parse(t.slice(start, end + 1))
  } catch {
    return null
  }
}

// 工作会话的结果必须是一个 JSON 对象；旧的合并助手数组结论不再转换或消费。
function normalizeParsed(parsed, raw, block) {
  if (Array.isArray(parsed)) return { status: "none", raw, text: raw.trim() }
  return normalize(parsed, raw, block)
}

function normalize(o, raw, block) {
  const s = String(o.status ?? "").toLowerCase()
  let status = "failed"
  if (["done", "ok", "success", "finished", "complete"].includes(s)) status = "done"
  else if (["need_decision", "need-decision", "ask", "question", "needs_decision"].includes(s)) status = "need_decision"
  else if (["blocked", "block", "cannot"].includes(s)) status = "blocked"
  else if (["failed", "fail", "error"].includes(s)) status = "failed"
  // 一工程一工作区：动过几个工程就交几条 prs；老格式只写 pr/prUrl 的也认。
  const prs = Array.isArray(o.prs) ? o.prs.map(normalizePr).filter((p) => p.repo && p.pr) : []
  let pr = Number(o.pr) > 0 ? Number(o.pr) : null
  let prUrl = String(o.prUrl ?? "")
  let branch = String(o.branch ?? "")
  if (prs.length) {
    const first = prs.find((p) => p.pr) ?? prs[0]
    if (!pr) pr = first.pr
    if (!prUrl) prUrl = first.prUrl ?? ""
    if (!branch) branch = first.branch ?? ""
  }
  return {
    status,
    branch,
    pr,
    prUrl,
    tests: String(o.tests ?? ""),
    summary: String(o.summary ?? o.note ?? ""),
    question: String(o.question ?? ""),
    prs,
    raw,
    block,
  }
}

// 执行会话交的 prs[]：一个工程一条。
function normalizePr(it) {
  const o = it ?? {}
  const pr = Number(o.pr) > 0 ? Number(o.pr) : null
  return {
    repo: String(o.repo ?? "").trim(),
    branch: String(o.branch ?? "").trim(),
    pr,
    prUrl: String(o.prUrl ?? "").trim(),
  }
}

// 运行环境附录：创建会话时现采现注（飞书/微信通道状态与回投目标等），配置改动即时生效、与服务重启解耦。
// 纯数据入参（调用方从 cfg/网关现采），本模块不感知 ctx。
export function runtimeEnvSection({ feishu = null, wechat = null } = {}) {
  const lines = []
  if (feishu?.enabled) {
    lines.push("## 运行环境（本会话创建时现采，均为最新值）", `- 飞书通道：已启用（长连接入站${feishu.appId ? `，app ${feishu.appId}` : ""}${feishu.running === false ? "，当前未运行" : ""}）`)
    if ((feishu.groups?.high ?? []).length) lines.push(`- 全收群 chatId：${feishu.groups.high.join("、")}`)
    if (feishu.botOpenId) lines.push(`- 机器人 open_id：${feishu.botOpenId}`)
    lines.push('- 给用户发飞书消息：`foreman send --type feishu --chat-id <chatId> --markdown "<内容>"`（chatId 用消息来源附带的 id，或上面的全收群）')
  }
  if (wechat?.enabled) {
    lines.push("", `- 微信通道：已启用（iLink 长轮询入站，仅私聊${wechat.running === false ? "，当前未运行" : ""}${wechat.loggedIn === false ? "，等待扫码绑定" : ""}）`)
    lines.push('- 给用户发微信消息：`foreman send --type wechat --chat-id <发送者id> --markdown "<内容>"`（发送者 id 用微信消息来源附带的 chatId；iLink 只允许在最近 24h 内有来消息的会话主动发）')
  }
  return lines.join("\n")
}
