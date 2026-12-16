// 外置定时任务定义（~/.foreman/schedules/<名称>.json）：迁移、覆盖生效、页面回写、workHours 置顶。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  schedulesDir,
  readScheduleFileDefs,
  writeScheduleFileDef,
  ensureScheduleFiles,
  applyScheduleFileOverrides,
  customAgentSchedules,
  createAgentSchedule,
  applySchedules,
  listSchedules,
} from "../src/core/schedules.mjs"

async function withDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-sched-"))
  process.env.FOREMAN_SCHEDULES_DIR = dir
  t.after(() => {
    delete process.env.FOREMAN_SCHEDULES_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function baseCfg() {
  return {
    router: { enabled: true, cron: "* * * * *" },
    agentSchedules: [
      { id: "daily-brief", label: "日报", cron: "0 9 * * *", enabled: true, prompt: "写日报", cwd: "", detail: "" },
    ],
  }
}

test("ensureScheduleFiles：内置 lane + 现有自定义任务迁移成定义文件", async (t) => {
  await withDir(t)
  const cfg = baseCfg()
  const written = ensureScheduleFiles(cfg)
  assert.equal(written.length, 2, "1 lane（router）+ 1 custom")
  const defs = readScheduleFileDefs().map((x) => x.def)
  const byId = new Map(defs.map((d) => [d.id, d]))
  assert.equal(byId.get("router").executor, "script")
  assert.equal(byId.get("daily-brief").executor, "agent")
  assert.equal(byId.get("daily-brief").prompt, "写日报")
  // 幂等：已有文件不覆盖
  const before = fs.readFileSync(path.join(schedulesDir(), "router.json"), "utf8")
  ensureScheduleFiles(cfg)
  assert.equal(fs.readFileSync(path.join(schedulesDir(), "router.json"), "utf8"), before)
})

test("applyScheduleFileOverrides：文件覆盖 cron/enabled；agent 任务并入 customAgentSchedules", async (t) => {
  await withDir(t)
  const cfg = baseCfg()
  ensureScheduleFiles(cfg)
  // 改文件：router 关掉 + 改 cron
  writeScheduleFileDef({ id: "router", label: "x", cron: "*/13 * * * *", enabled: false, executor: "script", script: "router" })
  // 新增一个纯文件的 agent 任务
  writeScheduleFileDef({ id: "file-task", label: "文件任务", cron: "30 8 * * 1-5", enabled: true, executor: "agent", prompt: "跑巡检", cwd: "", detail: "" })
  const { applied, agentFromFile } = applyScheduleFileOverrides(cfg)
  assert.ok(applied.includes("router"))
  assert.equal(agentFromFile, 2, "file-task + 迁移来的 daily-brief 都算文件任务")
  assert.equal(cfg.router.enabled, false, "文件 enabled=false 覆盖")
  assert.equal(cfg.router.cron, "*/13 * * * *")
  const customs = customAgentSchedules(cfg).map((x) => x.id)
  assert.ok(customs.includes("file-task"), "文件 agent 任务进运行时清单")
  assert.ok(customs.includes("daily-brief"), "迁移的文件任务也在运行时清单")
  assert.equal(customs.filter((x) => x === "daily-brief").length, 1, "同 id 不重复（文件优先）")
})

test("createAgentSchedule / applySchedules：改动回写定义文件", async (t) => {
  await withDir(t)
  const cfg = baseCfg()
  ensureScheduleFiles(cfg)
  const { item } = createAgentSchedule(cfg, { id: "new-task", cron: "0 12 * * *", prompt: "午间检查" })
  assert.equal(item.id, "new-task")
  const defs = readScheduleFileDefs().map((x) => x.def)
  assert.ok(defs.some((d) => d.id === "new-task" && d.prompt === "午间检查"), "新建任务落定义文件")
  // 页面启停：router 关掉 → 文件 enabled=false
  applySchedules(cfg, { router: false })
  const router = JSON.parse(fs.readFileSync(path.join(schedulesDir(), "router.json"), "utf8"))
  assert.equal(router.enabled, false)
  assert.equal(router.cron, "* * * * *", "未改的 cron 保持")
  // 改 cron 也回写
  applySchedules(cfg, { router: { cron: "*/2 * * * *" } })
  const router2 = JSON.parse(fs.readFileSync(path.join(schedulesDir(), "router.json"), "utf8"))
  assert.equal(router2.cron, "*/2 * * * *")
})

test("listSchedules：工作时间窗置顶为唯一内置项", async (t) => {
  await withDir(t)
  const cfg = baseCfg()
  ensureScheduleFiles(cfg)
  const rows = listSchedules(cfg, {})
  assert.equal(rows[0].id, "workHours", "workHours 第一行")
  const ids = rows.map((r) => r.id)
  assert.equal(new Set(ids).size, ids.length, "无重复")
})
