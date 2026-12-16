// 提示词加载（2026-12-11 口径，统一目录 ~/.foreman/agents/）：
// - 岗位与 router 提示词**只走外置**：~/.foreman/agents/<名称>.md 即岗位（router 也一样，
//   读 agents/router.md，内置不再保留）；缺失时报错并指向仓库 examples/prompts/agents/。
// 每次调用都现读文件（进程内无缓存）：改 md 当场生效，服务免重启。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const FILES = {
  router: "router-prompt.md",
}

export const BUILTIN_PROMPT_LANES = Object.keys(FILES)

// lane 提示词外置目录（与岗位同目录 ~/.foreman/agents/，同名覆盖内置）。

export function builtinPrompt(lane = "router") {
  const normalized = lane === "inspector" ? "router" : lane
  if (normalized !== "router") {
    throw new Error(`该 lane 提示词已随 gitea 集成移除：${lane}（router 提示词在 ${path.join(AGENT_PROMPTS_DIR, "router.md")}）`)
  }
  const p = path.join(AGENT_PROMPTS_DIR, "router.md")
  if (!fs.existsSync(p)) {
    throw new Error(`router 提示词缺失：${p}（内置已不再保留——把仓库 examples/prompts/agents/router.md 复制过去即可）`)
  }
  const text = fs.readFileSync(p, "utf8")
  if (!text.trim()) throw new Error(`router 提示词是空文件：${p}`)
  return text
}

// 子智能体岗位提示词的绝对路径：运行时算出（src/dist 各自成立），写进 router 首句
// 让独立子会话自读——delivered 会话没有 --cwd，提示词引用必须绝对路径。
//
// 岗位解析（2026-12-10 用户拍板，取代「只认内置四岗」的硬编码白名单）：
//   1) 固定文件夹 ~/.foreman/agents/<名称>.md 优先——外置岗位运行时可加，解析每次现读，服务免重启；
//   2) 没有同名外置件时回落 dist 内置（coder/reviewer/researcher/acceptance，随代码同版本同评审）。
// 内置岗位的提示词主本仍在 dist，固定文件夹不是运行时副本、不回灌内置：内置更新随发版走。
export const AGENT_PROMPTS_DIR = path.join(os.homedir(), ".foreman", "agents")

export function builtinAgentPromptPath(name = "coder") {
  const clean = String(name ?? "").trim()
  if (!/^[\w][\w.-]*$/.test(clean)) {
    throw new Error(`岗位名只允许字母数字与 . _ -（还要是文件名安全字符）：${clean || "（空）"}`)
  }
  const runtime = path.join(AGENT_PROMPTS_DIR, `${clean}.md`)
  if (fs.existsSync(runtime)) return runtime
  throw new Error(
    `岗位提示词缺失：${clean}（内置已不再保留——把仓库 examples/prompts/agents/${clean}.md 复制到 ${runtime} 即可；外置岗位放 ${AGENT_PROMPTS_DIR}/<名称>.md 即岗位，无白名单）`,
  )
}

// 岗位清单：全部来自外置（~/.foreman/agents/<名称>.md，README 除外）。内置岗位已不再保留。
export function listAgentPrompts() {
  const out = []
  let entries = []
  try {
    entries = fs.readdirSync(AGENT_PROMPTS_DIR)
  } catch {}
  for (const e of entries) {
    if (!e.endsWith(".md") || /^readme\.md$/i.test(e)) continue
    const p = path.join(AGENT_PROMPTS_DIR, e)
    let ok = false
    try {
      ok = fs.statSync(p).isFile()
    } catch {}
    if (!ok) continue
    out.push({ name: e.slice(0, -3), source: "external", path: p, overrides: false })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}
