import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { agentExecutor, runConfiguredScript, scriptExecutor } from "../src/core/executors.mjs"

const SERVICE = fileURLToPath(new URL("../src/service.mjs", import.meta.url))

const cfg = () => ({ router: {} })

test("执行器默认配置是包内脚本的绝对路径，导出函数与脚本一致", async () => {
  const config = cfg()
  const router = scriptExecutor(config, "router")
  assert.deepEqual(router, { path: SERVICE, exportName: "pollOnce", args: {} })
  assert.ok(path.isAbsolute(router.path), `脚本路径必须是绝对路径：${router.path}`)
  const mod = await import(pathToFileURL(router.path).href)
  assert.equal(typeof mod[router.exportName], "function")
  assert.equal(agentExecutor(config).custom, false)
  assert.ok(agentExecutor(config).prompt.length > 100)
})

test("runConfiguredScript 动态调用配置的导出函数，并传入原始 JSON 参数", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-script-executor-"))
  const file = path.join(dir, "fixture.mjs")
  fs.writeFileSync(file, "export async function collect(ctx, args) { return { ok: true, marker: ctx.marker, args } }\n")
  const config = cfg()
  config.router.script = { path: file, exportName: "collect", args: { limit: 3, nested: { labels: ["ready"] } } }
  const result = await runConfiguredScript({ cfg: config, marker: "same-ctx" }, "router")
  assert.equal(result.ok, true)
  assert.equal(result.marker, "same-ctx")
  assert.deepEqual(result.args, { limit: 3, nested: { labels: ["ready"] } })
})

test("脚本加载与导出函数错误给出可定位的信息", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-script-error-"))
  const file = path.join(dir, "fixture.mjs")
  fs.writeFileSync(file, "export const value = 42\n")
  const config = cfg()
  config.router.script = { path: file, exportName: "missing", args: {} }
  await assert.rejects(() => runConfiguredScript({ cfg: config }, "router"), /没有导出函数 missing/)
  config.router.script.path = path.join(dir, "not-found.mjs")
  await assert.rejects(() => runConfiguredScript({ cfg: config }, "router"), /加载定时脚本失败/)
})

test("脚本路径只认绝对路径，相对路径直接报错", async () => {
  const config = cfg()
  config.router.script = { path: "src/service.mjs", exportName: "pollOnce", args: {} }
  await assert.rejects(() => runConfiguredScript({ cfg: config }, "router"), /定时脚本必须是绝对路径/)
})
