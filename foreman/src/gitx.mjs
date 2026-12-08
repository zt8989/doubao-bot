// git + herdr：每个工单在自己的 worktree 里做，不碰用户正在用的那份工作区。
// worktree 由 herdr 创建（它同时会在 herdr 里开一个工作区）；herdr 不可用或失败时
// 才退回原生 `git worktree add`，并且把原因写进日志。
import fs from "node:fs"
import path from "node:path"
import { exec, execShell, expandHome } from "./util.mjs"

export class GitError extends Error {
  constructor(message, extra = {}) {
    super(message)
    Object.assign(this, { code: "git_error" }, extra)
  }
}

export async function git(args, { cwd, timeout = 60000 } = {}) {
  try {
    return await exec("git", args, { cwd, timeout })
  } catch (e) {
    throw new GitError(e.message, { args, cwd })
  }
}

export async function fetchBase(repoDir, base) {
  return git(["fetch", "origin", base, "--quiet"], { cwd: repoDir, timeout: 120000 })
}

export async function branchExists(repoDir, branch) {
  try {
    await git(["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: repoDir })
    return true
  } catch {
    return false
  }
}

// worktree 落在主 checkout 里时（worktreeDir 配了相对路径），把它的顶层目录写进
// .git/info/exclude：不动用户提交的 .gitignore，主仓的 git add -A / status 也不会
// 把 worktree 内容当成改动卷进来。幂等：已在就跳过。返回是否写了。
export function ensureWorktreeIgnored(repoDir, wt, log = () => {}) {
  const rel = path.relative(repoDir, wt).replaceAll("\\", "/")
  if (!rel || rel.startsWith("..")) return false
  const entry = `${rel.split("/")[0]}/`
  // 主 checkout 的 .git 一般是目录；克隆成 worktree 的罕见形态里它是文件（gitdir: 指过去）。
  const dotGit = path.join(repoDir, ".git")
  let gitDir = dotGit
  if (fs.statSync(dotGit).isFile()) {
    const m = /^gitdir:\s*(.+)\s*$/.exec(fs.readFileSync(dotGit, "utf8")) ?? []
    if (!m[1]) return false
    gitDir = path.resolve(repoDir, m[1].trim())
  }
  const file = path.join(gitDir, "info", "exclude")
  const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  const hit = cur.split("\n").map((l) => l.trim()).includes(entry)
  if (hit) return false
  fs.mkdirSync(path.join(gitDir, "info"), { recursive: true })
  fs.writeFileSync(file, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}${entry}\n`)
  log(`已把 ${entry} 写进 .git/info/exclude（主仓 git add -A 不会卷进 worktree）`)
  return true
}

// createWorktree：已有就复用（上次没做完的），没有就让 herdr 从 origin/<base> 开。
export async function createWorktree({
  repoDir,
  worktreeDir,
  branch,
  base,
  herdrBin = "herdr",
  useHerdr = true,
  log = () => {},
}) {
  repoDir = expandHome(repoDir)
  worktreeDir = expandHome(worktreeDir)
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    throw new GitError(`不是 git 仓库：${repoDir}`)
  }
  // 分隔符统一成正斜杠：这个路径会进账本、进提示词，Windows 上不能混出反斜杠
  const wt = path.join(worktreeDir, branch.replace(/\//g, "-")).replaceAll("\\", "/")
  if (fs.existsSync(path.join(wt, ".git"))) {
    return { path: wt, reused: true, branch, backend: "existing" }
  }
  if (fs.existsSync(wt)) throw new GitError(`目录已存在但不是 git worktree：${wt}`)
  fs.mkdirSync(worktreeDir, { recursive: true })
  // worktree 在主 checkout 里面（相对路径口径）时先排外，再建目录。
  try {
    ensureWorktreeIgnored(repoDir, wt, log)
  } catch (e) {
    log(`写 .git/info/exclude 失败（主仓 add -A 可能卷进 worktree）：${String(e.message).slice(0, 200)}`)
  }
  await fetchBase(repoDir, base)

  if (useHerdr) {
    try {
      await exec(
        herdrBin,
        [
          "worktree",
          "create",
          "--cwd",
          repoDir,
          "--branch",
          branch,
          "--base",
          `origin/${base}`,
          "--path",
          wt,
          "--no-focus",
          "--trust-repository",
        ],
        { timeout: 180000 }
      )
      return { path: wt, reused: false, branch, backend: "herdr" }
    } catch (e) {
      log(`herdr 建工作区失败，退回 git worktree add：${String(e.message).slice(0, 300)}`)
    }
  }

  if (await branchExists(repoDir, branch)) {
    await git(["worktree", "add", wt, branch], { cwd: repoDir, timeout: 120000 })
  } else {
    await git(["worktree", "add", "-B", branch, wt, `origin/${base}`], { cwd: repoDir, timeout: 120000 })
  }
  return { path: wt, reused: false, branch, backend: "git" }
}

export async function worktreeRemove(repoDir, wt) {
  try {
    await git(["worktree", "remove", "--force", wt], { cwd: expandHome(repoDir), timeout: 60000 })
    return true
  } catch {
    return false
  }
}

export async function statusPorcelain(wt) {
  const r = await git(["status", "--porcelain"], { cwd: wt })
  return r.stdout.trim()
}

export async function commitsAhead(wt, base) {
  const r = await git(["rev-list", "--count", `origin/${base}..HEAD`], { cwd: wt })
  return Number(r.stdout.trim()) || 0
}

export async function diffStat(wt, base) {
  const r = await git(["diff", "--stat", `origin/${base}...HEAD`], { cwd: wt })
  return r.stdout.trim()
}

export async function currentBranch(wt) {
  const r = await git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: wt })
  return r.stdout.trim()
}

export async function pushBranch(wt, branch) {
  return git(["push", "-u", "origin", `${branch}:${branch}`], { cwd: wt, timeout: 180000 })
}

export async function recentCommits(wt, base, n = 10) {
  const r = await git(["log", "--format=%h %s", `origin/${base}..HEAD`, `-n`, String(n)], { cwd: wt })
  return r.stdout.trim()
}

// cleanupMergedWorktree：PR 合并后的本地收尾——关 herdr 工作区、删 git worktree、安全删本地分支。
// 全部尽力而为：任何一步失败只写进 notes，不反过来推翻「已经合并」这个事实；
// worktree 有未提交改动时 git worktree remove 会拒绝，那就保留并写明原因（不 force）。
export async function cleanupMergedWorktree({
  repoDir,
  worktree,
  branch = "",
  herdrBin = "herdr",
  useHerdr = true,
  log = () => {},
} = {}) {
  const notes = []
  const out = { herdrClosed: false, worktreeRemoved: false, branchDeleted: false, notes }
  if (!worktree) {
    notes.push("账本里没有 worktree 记录，跳过本地清理")
    return out
  }
  repoDir = expandHome(repoDir)
  worktree = expandHome(worktree)

  if (useHerdr) {
    try {
      const r = await exec(herdrBin, ["workspace", "list"], { timeout: 60000 })
      const list = JSON.parse(r.stdout)?.result?.workspaces ?? []
      const hits = list.filter((w) => w?.worktree?.checkout_path === worktree)
      for (const w of hits) {
        await exec(herdrBin, ["workspace", "close", w.workspace_id], { timeout: 60000 })
        out.herdrClosed = true
        notes.push(`herdr 工作区 ${w.label || w.workspace_id} 已关闭`)
      }
      if (!hits.length) notes.push("herdr 里没有这个 worktree 对应的工作区")
    } catch (e) {
      notes.push(`herdr 收尾失败：${String(e.message).slice(0, 200)}`)
    }
  }

  if (fs.existsSync(worktree)) {
    try {
      await git(["worktree", "remove", worktree], { cwd: repoDir, timeout: 120000 })
      out.worktreeRemoved = true
      notes.push("worktree 已删除")
    } catch (e) {
      notes.push(`worktree 保留（删除被拒，可能有未提交改动）：${String(e.message).slice(0, 200)}`)
    }
  } else {
    out.worktreeRemoved = true
    notes.push("worktree 目录已不存在")
  }
  try {
    await git(["worktree", "prune"], { cwd: repoDir, timeout: 60000 })
  } catch (e) {
    log(`worktree prune 失败：${e.message}`)
  }

  if (branch) {
    try {
      await git(["branch", "-d", branch], { cwd: repoDir, timeout: 60000 })
      out.branchDeleted = true
      notes.push(`本地分支 ${branch} 已删除`)
    } catch {
      notes.push(`本地分支 ${branch} 保留（-d 判定未合并或分支不存在）`)
    }
  }
  return out
}

// runWorktreeHooks：worktree 创建/复用后跑 repos[].worktreeHook（如 pnpm install）。
// 在 worktree 目录里顺序执行（bash -lc，带 nvm/homebrew PATH）；任一条失败即停。
// 语义是 warn-and-continue：失败不阻塞工作区交付，结果由调用方记进账本/返回 payload。
export async function runWorktreeHooks(repoCfg, wt, log = () => {}) {
  const raw = repoCfg?.worktreeHook
  const hooks = (Array.isArray(raw) ? raw : [raw]).filter((c) => typeof c === "string" && c.trim())
  const results = []
  for (const cmd of hooks) {
    try {
      await execShell(cmd, { cwd: wt, timeout: 600000 })
      results.push({ cmd, ok: true })
    } catch (e) {
      const error = String(e.message ?? e).slice(-500)
      log(`worktree hook 失败（${repoCfg?.name ?? "?"}）：${cmd} —— ${error.slice(-200)}`)
      results.push({ cmd, ok: false, error })
      break
    }
  }
  return { results, ok: results.every((r) => r.ok), error: results.find((r) => !r.ok)?.error ?? "" }
}
