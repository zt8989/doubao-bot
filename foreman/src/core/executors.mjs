// Schedule 执行器配置：页面展示、持久化与实际运行共用同一份定义。
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { builtinPrompt } from "../builtin-prompts.mjs"

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

// 脚本型定时任务一律按绝对路径加载：入口就在本包的 src 里，按当前运行副本（dist 或源码）定位，
// 不配相对路径，两份副本也不会互相解析到对方的文件上。路径用 path.join，Windows 上不会出混排分隔符。
const SCRIPT_DEFAULTS = {
  pickup: { path: path.join(PACKAGE_ROOT, "src", "service.mjs"), exportName: "pickupPollOnce", args: {} },
  prWatch: { path: path.join(PACKAGE_ROOT, "src", "service.mjs"), exportName: "prPollOnce", args: {} },
  mail: { path: path.join(PACKAGE_ROOT, "src", "mailflow.mjs"), exportName: "mailPollOnce", args: {} },
  router: { path: path.join(PACKAGE_ROOT, "src", "service.mjs"), exportName: "pollOnce", args: {} },
  apiWatch: { path: path.join(PACKAGE_ROOT, "src", "apiwatch.mjs"), exportName: "apiWatchOnce", args: {} },
  mergeWatch: { path: path.join(PACKAGE_ROOT, "src", "mergewatch.mjs"), exportName: "mergeWatchOnce", args: {} },
}

const object = (value) => value && typeof value === "object" && !Array.isArray(value)

export function scriptExecutor(cfg, id) {
  const fallback = SCRIPT_DEFAULTS[id]
  if (!fallback) throw new Error(`${id} 不是脚本执行器`)
  const configured = object(cfg?.[id]?.script) ? cfg[id].script : {}
  return {
    path: String(configured.path ?? fallback.path).trim() || fallback.path,
    exportName: String(configured.exportName ?? fallback.exportName).trim() || fallback.exportName,
    args: object(configured.args) ? { ...configured.args } : {},
  }
}

export function normalizeScriptExecutor(value, cfg, id) {
  if (!object(value)) throw new Error(`${id} 的 script 必须是对象`)
  const current = scriptExecutor(cfg, id)
  const pathValue = String(value.path ?? current.path).trim()
  const exportName = String(value.exportName ?? current.exportName).trim()
  const args = value.args ?? current.args
  if (!pathValue) throw new Error("脚本路径不能为空")
  if (!exportName) throw new Error("脚本导出函数不能为空")
  if (!object(args)) throw new Error("脚本参数必须是 JSON 对象")
  return { path: pathValue, exportName, args: { ...args } }
}

export function agentExecutor(cfg) {
  const configured = object(cfg?.router?.agent) ? cfg.router.agent : {}
  const customPrompt = String(configured.prompt ?? "")
  return {
    prompt: customPrompt.trim() ? customPrompt : builtinPrompt("router"),
    custom: Boolean(customPrompt.trim()),
  }
}

export function normalizeAgentExecutor(value) {
  if (!object(value)) throw new Error("router 的 agent 必须是对象")
  if ("prompt" in value && typeof value.prompt !== "string") throw new Error("Agent 提示词必须是字符串")
  // 空字符串表示恢复内置提示词；非空内容原样保留，避免破坏 Markdown 缩进。
  return { prompt: String(value.prompt ?? "") }
}

export async function runConfiguredScript(ctx, id, { manual = false } = {}) {
  const definition = scriptExecutor(ctx.cfg, id)
  // 只认绝对路径：没有相对路径分支，配错就直接报，不去猜该按谁解析。
  if (!path.isAbsolute(definition.path)) throw new Error(`定时脚本必须是绝对路径：${definition.path}`)
  const file = definition.path
  let module
  try {
    module = await import(pathToFileURL(file).href)
  } catch (error) {
    throw new Error(`加载定时脚本失败 ${definition.path}：${error.message}`)
  }
  const run = module[definition.exportName]
  if (typeof run !== "function") {
    throw new Error(`定时脚本 ${definition.path} 没有导出函数 ${definition.exportName}`)
  }
  const args = ["prWatch", "pickup", "apiWatch", "mergeWatch"].includes(id) ? { ...definition.args, force: manual } : { ...definition.args }
  return run(ctx, args)
}
