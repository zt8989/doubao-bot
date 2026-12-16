// 通知口径与单实例锁。
//
// 工单 / PR 扫描与派单链路已随 gitea 集成一并移除，这里只保留与会话监听、
// 结果通知、租约锁相关的通用部分。
import fs from "node:fs"
import path from "node:path"
import { nowIso } from "./util.mjs"

export const issueKey = (repo, n) => `${repo}#${n}`

// 收口要通知哪些状态；和 state.json 里的状态名一致（服务侧复用）。
export const NOTIFY_EVENTS = ["done", "pr-open", "needs-human", "blocked", "escalated", "failed"]

// 通知目标：显式配了 session 就用它（id 或侧边栏标题都行）；写 auto 时取调用方会话 id。
export function notifyTarget(notify = {}, env = process.env) {
  if (!notify || notify.enabled === false) return ""
  const s = String(notify.session ?? "auto").trim()
  if (s && s !== "auto") return s
  return String(env.MCP_VM_CONVERSATION_ID ?? "").trim()
}

// 这一条结果值不值得通知。
export function shouldNotify(notify = {}, state = "") {
  if (!notify || notify.enabled === false) return false
  const events = Array.isArray(notify.events) ? notify.events : NOTIFY_EVENTS
  return events.includes(String(state ?? ""))
}

// 通知正文：一眼能看出哪条单、什么结果、有没有 PR、是哪条会话跑出来的。
// 执行会话 id 必须带：编排会话要靠它载体 info 排查 / 续跑，光给工单号无从下手。
export function notifyText(issue = {}, out = {}) {
  const title = String(issue.title ?? "").trim()
  const head = `${issue.repo ? `${issue.repo} ` : ""}${issue.number != null ? `#${issue.number}` : ""}${title ? ` ${title}` : ""}`.trim()
  const lines = [`【foreman】${head}`, `状态：${out.state ?? "unknown"}`]
  if (out.session) lines.push(`执行会话：${out.session}${out.sessionName && out.sessionName !== out.session ? `（${out.sessionName}）` : ""}`)
  if (out.branch) lines.push(`分支：${out.branch}`)
  // 一工程一工作区：跨工程时先把这份清单摆出来，编排侧一眼看清这条单动了几处。
  const workspaces = Array.isArray(out.workspaces) ? out.workspaces : []
  if (workspaces.length > 1) {
    lines.push(`工作区（${workspaces.length} 个工程）：`)
    for (const w of workspaces) lines.push(`- ${w.repo} → ${w.branch ?? ""}${w.worktree ? `（${w.worktree}）` : ""}`)
  }
  if (out.pr) lines.push(`PR：#${out.pr}${out.prUrl ? ` ${out.prUrl}` : ""}`)
  if (out.merged) lines.push(`合并：已合并 PR #${out.pr}`)
  else if (out.mergeError) lines.push(`合并失败：${String(out.mergeError).slice(0, 200)}`)
  if (out.cleanup?.notes?.length) lines.push(`清理：${out.cleanup.notes.join("；")}`)
  if (out.reason) lines.push(`原因：${String(out.reason).slice(0, 200)}`)
  // 合并也交一个 RESULT 块：编排会话读完就能收尾、这条通知会话随后可归档（载体 archive）。
  if (out.merged && out.pr) {
    const summary = [`PR #${out.pr} 已合并`, ...(out.cleanup?.notes ?? [])].join("；")
    lines.push("", `<RESULT>${JSON.stringify({
      status: "done",
      pr: out.pr,
      prUrl: out.prUrl || "",
      merged: true,
      cleanup: out.cleanup?.notes ?? [],
      summary: summary.slice(0, 400),
    })}</RESULT>`)
  }
  // 没有 RESULT 不等于失败：贴最近多轮对话，编排侧才能判断实际进展；旧适配器仍用最后一句兜底。
  if (out.conversation) {
    lines.push("", "没有检测到 RESULT，执行会话的最后对话原文：", String(out.conversation))
  } else if (out.lastReply) {
    lines.push("", "没有检测到 RESULT，执行会话的最后一条回复原文：", String(out.lastReply).slice(-1500))
  }
  return lines.join("\n")
}

// 这些状态说明这条单已经被处理过一遍，不再自动捞。
export const CLOSED_STATES = new Set(["done", "needs-human", "blocked", "escalated", "pr-open"])

// ---- 单实例锁：一轮只允许一个进程写状态 ----

export function acquireLock(file, { staleHours = 6 } = {}) {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8"))
    if (d.pid && isAlive(d.pid) && Date.now() - new Date(d.at).getTime() < staleHours * 3600000) {
      return null
    }
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: nowIso() }))
  return file
}

export function releaseLock(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8"))
    if (d.pid === process.pid) fs.rmSync(file, { force: true })
  } catch {}
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
