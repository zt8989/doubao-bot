// 内置提示词：编排、派单、合并与 router agent 各一份，随代码走（src/builtin/*.md）。
// 配置里 sessionFlow.promptFile / deliver.promptFile / products[].promptFile 留空时就用这里的，
// 提示词和编排逻辑同版本、同评审——不再靠 ~/.foreman/prompts 下的运行时副本。
// 另有 src/builtin/agents/*.md：按智能体拆分的岗位提示词（coder/reviewer），
// zcode 载体下 router 用 foreman session open 开独立工作会话，把这里的绝对路径写进首句让子会话自读。
// 每次调用都现读文件（进程内无缓存）：改 md 当场生效，服务免重启。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const FILES = {
  orchestrator: "orchestrator-prompt.md",
  dispatch: "dispatch-prompt.md",
  router: "router-prompt.md",
  merge: "merge-prompt.md",
}

// 子智能体岗位提示词：名字 → builtin/agents/<name>.md。
const AGENT_PROMPT_FILES = {
  coder: "agents/coder.md",
  reviewer: "agents/reviewer.md",
  researcher: "agents/researcher.md",
  acceptance: "agents/acceptance.md",
}

export const BUILTIN_PROMPT_LANES = Object.keys(FILES)

export function builtinPrompt(lane = "dispatch") {
  const normalized = lane === "inspector" ? "router" : lane
  const key = ["orchestrator", "router", "merge"].includes(normalized) ? normalized : "dispatch"
  const file = new URL(`./builtin/${FILES[key]}`, import.meta.url)
  let text = ""
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (e) {
    throw new Error(`读不到内置提示词 ${FILES[key]}：${e.message}`)
  }
  if (!text.trim()) throw new Error(`内置提示词是空文件：${FILES[key]}`)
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
  const file = AGENT_PROMPT_FILES[clean]
  if (file) {
    const p = fileURLToPath(new URL(`./builtin/${file}`, import.meta.url))
    let ok = false
    try {
      ok = fs.statSync(p).isFile()
    } catch {}
    if (ok) return p
    throw new Error(`智能体提示词文件不存在：${file}（期望在 ${p}）`)
  }
  throw new Error(`role 只支持：内置 coder|reviewer|researcher|acceptance，或把 ${clean}.md 放进 ${AGENT_PROMPTS_DIR}/ 成为外置岗位（没找到 ${runtime}）`)
}

// 岗位清单：外置（~/.foreman/agents/<名称>.md，README 除外）+ 内置四岗。
// 同名时外置生效（解析口径外置优先），该内置标 overrides 标记仍列出——roles 命令全量可见。
export function listAgentPrompts() {
  const out = []
  const external = new Set()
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
    const name = e.slice(0, -3)
    external.add(name)
    out.push({ name, source: "external", path: p, overrides: Boolean(AGENT_PROMPT_FILES[name]) })
  }
  for (const name of Object.keys(AGENT_PROMPT_FILES)) {
    if (external.has(name)) continue
    const p = builtinAgentPromptPath(name)
    out.push({ name, source: "builtin", path: p, overrides: false })
  }
  return out.sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : a.source === "external" ? -1 : 1))
}
