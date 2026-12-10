// 定时任务只以 SQLite 为准；config.json 仅在首次初始化时提供旧配置迁移值。
// 页面上一键启停，写入 agent_schedules / agent_schedule_settings 并立刻重排定时器。
// 定义面（2026-12-10 用户拍板）：除「工作时间窗」（内置、列表置顶）外，任务定义一律外置到
// ~/.foreman/schedules/<名称>.json——内置 lane 的文件覆盖 cron/enabled（执行器仍由代码绑定），
// 其他文件是自定义 Agent 任务；页面启停/改 cron 回写文件，SQLite 只留运行时簿记。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { expandHome, inWorkHours } from "../util.mjs"
import { validateCron, nextCronTime } from "./cron.mjs"
import { normalizeScriptExecutor, scriptExecutor } from "./executors.mjs"
import { agentScheduleCwd } from "../config.mjs"

const pad = (n) => String(n).padStart(2, "0")

export const SCHEDULE_IDS = ["pickup", "prWatch", "mail", "router", "workHours", "apiWatch", "mergeWatch"]

/** 配置里登记的自定义 Agent 定时任务（每条到点新开一条豆包会话）。 */
export function customAgentSchedules(cfg) {
  return Array.isArray(cfg?.agentSchedules) ? cfg.agentSchedules : []
}

const BUILTIN_SCHEDULE_IDS = ["pickup", "prWatch", "mail", "router", "apiWatch", "mergeWatch"]

/** 创建自定义 Agent 任务时占用的保留 id：内置任务 + 没有独立 cron 的两项。 */
const RESERVED_SCHEDULE_IDS = [...BUILTIN_SCHEDULE_IDS, "inspector", "workHours"]

// ---- 外置任务定义固定文件夹 ----

// 每次调用现读 env，测试可用 FOREMAN_SCHEDULES_DIR 指临时目录。
// node:test 子进程（NODE_TEST_CONTEXT）且未显式指定时返回空串=外置机制整体停用：
// 不读（免得别的测试文件写的定义污染本文件夹具）也不写（免得夹具配置写进共享目录/真实目录，
// 2026-12-10 实测：daily-stats 夹具定义被 router 测试当真任务开跑）。
export function schedulesDir() {
  const env = String(process.env.FOREMAN_SCHEDULES_DIR ?? "").trim()
  if (env) return env
  if (process.env.NODE_TEST_CONTEXT) return ""
  return path.join(os.homedir(), ".foreman", "schedules")
}

const LANE_LABELS = {
  pickup: "我的工单自动接单",
  prWatch: "他人 PR 扫描",
  mail: "邮件轮询",
  router: "执行会话轮询",
  apiWatch: "存量接口变更巡检",
  mergeWatch: "合并目标巡检",
}

/** 读固定文件夹的全部任务定义：<名称>.json，坏文件跳过不炸启动。停用态（空目录）返回空。 */
export function readScheduleFileDefs() {
  const dir = schedulesDir()
  if (!dir) return []
  let entries = []
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const e of entries) {
    if (!e.endsWith(".json")) continue
    const file = path.join(dir, e)
    let raw
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      continue
    }
    if (!raw || typeof raw !== "object") continue
    const id = String(raw.id ?? e.replace(/\.json$/, "")).trim()
    if (!id || !/^[a-z][a-z0-9_-]*$/i.test(id)) continue
    out.push({
      file,
      def: {
        id,
        label: String(raw.label ?? "").trim() || id,
        cron: String(raw.cron ?? "").trim(),
        enabled: raw.enabled !== false,
        executor: raw.executor === "script" ? "script" : "agent",
        script: String(raw.script ?? "").trim(),
        prompt: String(raw.prompt ?? ""),
        cwd: String(raw.cwd ?? ""),
        detail: String(raw.detail ?? ""),
      },
    })
  }
  return out
}

/** 写一条任务定义文件（文件是定义面；同 id 覆盖）。停用态（空目录）跳过。 */
export function writeScheduleFileDef(def) {
  const dir = schedulesDir()
  if (!dir) return ""
  const body = {
    id: String(def.id ?? "").trim(),
    label: String(def.label ?? "").trim() || String(def.id ?? ""),
    cron: String(def.cron ?? "").trim(),
    enabled: def.enabled !== false,
    executor: def.executor === "script" ? "script" : "agent",
  }
  if (body.executor === "script") body.script = String(def.script ?? body.id)
  else {
    body.prompt = String(def.prompt ?? "")
    body.cwd = String(def.cwd ?? "")
    body.detail = String(def.detail ?? "")
  }
  fs.mkdirSync(schedulesDir(), { recursive: true })
  const file = path.join(schedulesDir(), `${body.id}.json`)
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`)
  return file
}

/** 首次初始化迁移：内置 lane + 现有自定义任务各写一份定义文件（已有文件不覆盖）。 */
export function ensureScheduleFiles(cfg) {
  const have = new Set(readScheduleFileDefs().map((x) => x.def.id))
  const written = []
  for (const id of BUILTIN_SCHEDULE_IDS) {
    if (have.has(id)) continue
    const section = cfg?.[id] ?? {}
    written.push(writeScheduleFileDef({
      id,
      label: LANE_LABELS[id] ?? id,
      cron: cronOf(cfg, id),
      enabled: id === "mergeWatch"
        ? cfg?.mergeWatch?.enabled !== false
        : id === "pickup"
          ? cfg?.pickup?.auto === true
          : section.enabled === true,
      executor: "script",
      script: id,
    }))
  }
  for (const item of customAgentSchedules(cfg)) {
    if (have.has(item.id)) continue
    written.push(writeScheduleFileDef({
      id: item.id,
      label: item.label || item.id,
      cron: item.cron,
      enabled: item.enabled !== false,
      executor: "agent",
      prompt: item.prompt,
      cwd: item.cwd ?? "",
      detail: item.detail ?? "",
    }))
  }
  return written
}

/** 文件覆盖生效：写回内存 cfg，cronOf/scheduleDefinitions/listSchedules 等既有读取点零改动生效。 */
export function applyScheduleFileOverrides(cfg) {
  const applied = []
  const fileAgentDefs = []
  for (const { def } of readScheduleFileDefs()) {
    if (BUILTIN_SCHEDULE_IDS.includes(def.id)) {
      if (def.executor !== "script") continue
      // 文件只定义 cron/enabled/label；执行器绑定（script）是代码的事，文件不覆盖。
      const section = { ...(cfg[def.id] ?? {}) }
      if (def.cron) section.cron = def.cron
      if (def.enabled !== undefined) section[def.id === "pickup" ? "auto" : "enabled"] = def.enabled === true
      cfg[def.id] = section
      applied.push(def.id)
    } else if (validateCron(def.cron).ok && String(def.prompt ?? "").trim()) {
      fileAgentDefs.push(def)
    }
  }
  // 自定义任务合并：文件优先，cfg.agentSchedules 里同 id 的丢弃（文件是定义面）。
  if (fileAgentDefs.length) {
    const fileIds = new Set(fileAgentDefs.map((d) => d.id))
    cfg.agentSchedules = [
      ...fileAgentDefs.map((d) => ({
        id: d.id,
        label: d.label || d.id,
        cron: d.cron,
        enabled: d.enabled !== false,
        prompt: d.prompt,
        cwd: agentScheduleCwd(d.cwd),
        detail: d.detail,
      })),
      ...customAgentSchedules(cfg).filter((item) => !fileIds.has(item.id)),
    ]
  }
  return { applied, agentFromFile: fileAgentDefs.length }
}

/**
 * 新建或按 id 覆盖一条自定义 Agent 定时任务（HTTP 创建入口用，不必改配置文件、不必重启）。
 * 只校验并把定义写回 cfg；落 SQLite 与重排定时器仍由 service 的 armSchedules 完成。
 */
export function createAgentSchedule(cfg, input = {}) {
  const raw = input && typeof input === "object" ? input : {}
  const id = String(raw.id ?? "").trim()
  if (!id) throw new Error("定时任务缺少 id")
  cfg.agentSchedules = [...customAgentSchedules(cfg)]
  const existing = cfg.agentSchedules.find((item) => item.id === id)
  // 新建才校验命名与保留字；覆盖已有任务按原 id 走，避免历史 id 被卡住。
  if (!existing && !/^[a-z][a-z0-9_-]{1,31}$/.test(id)) throw new Error(`定时任务 id 只能用小写字母、数字、_ 或 -：${id}`)
  if (!existing && RESERVED_SCHEDULE_IDS.includes(id)) throw new Error(`${id} 与内置定时任务重名`)
  const cron = validateCron(raw.cron)
  if (!cron.ok) throw new Error(`cron 不合法：${cron.error}`)
  const prompt = String(raw.prompt ?? "")
  if (!prompt.trim()) throw new Error("Agent 定时任务必须提供提示词 prompt")
  if (!existing && cfg.agentSchedules.length >= 10) throw new Error("Agent 定时任务最多 10 条")

  const item = {
    id,
    label: String(raw.label ?? "").trim() || existing?.label || id,
    cron: cron.expression,
    enabled: raw.enabled !== false,
    prompt,
    cwd: agentScheduleCwd(raw.cwd ?? existing?.cwd),
    detail: String(raw.detail ?? "").trim() || existing?.detail || "",
  }
  if (existing) Object.assign(existing, item)
  else cfg.agentSchedules.push(item)
  // 外置纪律：任务定义落固定文件夹（文件是定义面），cfg.agentSchedules 只是运行时投影。
  writeScheduleFileDef({
    id: item.id,
    label: item.label,
    cron: item.cron,
    enabled: item.enabled,
    executor: "agent",
    prompt: item.prompt,
    cwd: item.cwd,
    detail: item.detail,
  })
  return { item, created: !existing }
}

/**
 * 新建任务的首次触发时间：排到下一个 cron 点，不在创建当场立刻跑。
 * 想马上跑用 /api/schedules/run（或控制台「立即执行」）。
 */
export function firstRunAt(cron, at = new Date()) {
  return nextCronTime(cron, at)
}


/**
 * 启动时把 SQLite 中的任务定义灌回运行时配置。
 * 首次升级时，缺失的字段仍可取旧 config.json；initialized 写入后，文件里的调度字段不再生效。
 */
export function hydrateSchedules(cfg, store) {
  const rows = store.schedules()
  const byId = new Map(rows.map((row) => [row.id, row]))
  const initialized = store.scheduleSetting("initialized")?.value === true

  for (const id of BUILTIN_SCHEDULE_IDS) {
    const row = byId.get(id)
    if (!row) continue
    cfg[id] = {
      ...(cfg[id] ?? {}),
      [id === "pickup" ? "auto" : "enabled"]: row.enabled,
      cron: row.cron,
      ...(row.payload?.script ? { script: row.payload.script } : {}),
    }
  }

  const customRows = rows.filter((row) => row.kind === "agent" && row.id !== "inspector")
  if (initialized || customRows.length) {
    const legacy = customAgentSchedules(cfg)
    cfg.agentSchedules = customRows.map((row) => {
      const old = legacy.find((item) => item.id === row.id) ?? {}
      return {
        id: row.id,
        label: String(row.payload?.label ?? old.label ?? row.id),
        cron: row.cron,
        enabled: row.enabled,
        prompt: String(row.payload?.prompt ?? old.prompt ?? ""),
        cwd: agentScheduleCwd(row.payload?.cwd ?? old.cwd),
        detail: String(row.payload?.detail ?? old.detail ?? ""),
      }
    })
  }

  const workHours = store.scheduleSetting("workHours")
  if (workHours && typeof workHours === "object") cfg.workHours = { ...(cfg.workHours ?? {}), ...workHours }
  if (cfg.inspector && cfg.router) cfg.inspector = cfg.router
  return cfg
}

/** 运行时配置序列化成 SQLite 任务定义；脚本与 Agent 提示词也放在同一行 payload。 */
export function scheduleDefinitions(cfg) {
  const script = (id, enabled) => ({
    id,
    kind: id,
    executor: "script",
    cron: cronOf(cfg, id),
    enabled,
    payload: { script: scriptExecutor(cfg, id) },
  })
  return [
    script("pickup", cfg.pickup?.auto === true),
    script("prWatch", cfg.prWatch?.enabled === true),
    script("mail", cfg.mail?.enabled === true),
    script("router", (cfg.router ?? cfg.inspector)?.enabled === true),
    script("apiWatch", cfg.apiWatch?.enabled === true),
    // 合并目标巡检默认启用（cfg.mergeWatch.enabled !== false）：决定 teleagent 心跳下次跑 hotfix 还是 sit。
    script("mergeWatch", cfg.mergeWatch?.enabled !== false),
    ...customAgentSchedules(cfg).map((item) => ({
      id: item.id,
      kind: "agent",
      executor: "agent",
      cron: item.cron,
      enabled: item.enabled !== false,
      payload: { custom: true, label: item.label || item.id, prompt: String(item.prompt ?? ""), cwd: agentScheduleCwd(item.cwd), detail: String(item.detail ?? "") },
    })),
    // 停用旧持久 Schedule；旧 Inbox 事件仍由 router handler 兼容消费。
    { id: "inspector", kind: "inspector", executor: "agent", cron: cronOf(cfg, "router"), enabled: false },
  ]
}

/** 工作时间与迁移标记也落 SQLite，和任务定义在同一数据库完成初始化。 */
export function saveScheduleSettings(store, cfg) {
  store.tx(() => {
    store.saveScheduleSetting("workHours", {
      enabled: cfg.workHours?.enabled === true,
      days: [...(cfg.workHours?.days ?? [1, 2, 3, 4, 5])],
      start: String(cfg.workHours?.start ?? "08:30"),
      end: String(cfg.workHours?.end ?? "18:30"),
      offUntil: String(cfg.workHours?.offUntil ?? ""),
    })
    store.saveScheduleSetting("initialized", { value: true })
  })
}

function customScheduleRows(cfg, state = {}) {
  const runtimeOf = (id) => (state.agentSchedules ?? {})[id] ?? {}
  return customAgentSchedules(cfg).map((item) => {
    const runtime = runtimeOf(item.id)
    return {
      id: item.id,
      label: item.label || item.id,
      enabled: item.enabled !== false,
      cron: item.cron,
      executor: "agent",
      cwd: agentScheduleCwd(item.cwd),
      agent: { prompt: String(item.prompt ?? ""), cwd: agentScheduleCwd(item.cwd), custom: true },
      nextAt: runtime.nextAt || "",
      intervalSeconds: 0,
      detail: String(item.detail ?? "").trim() || "到点新开一条豆包会话，把提示词作为首句投递；跑完在本会话直接给最终回复",
      lastAt: runtime.lastAt || "",
      count: Number(runtime.count ?? 0),
      lastResult: runtime.lastResult ?? null,
      runnable: true,
      runLabel: "立即执行",
      running: runtime.running === true,
    }
  })
}

// 临时闭嘴恢复的时刻：今天还没到开始时间且今天是工作日就今天，否则下一个工作日。
export function nextWorkdayStart(cfg, at = new Date()) {
  const w = cfg?.workHours ?? {}
  const [h, m] = String(w.start ?? "08:30").split(":").map((x) => Number(x) || 0)
  const days = (w.days ?? [1, 2, 3, 4, 5]).map(Number)
  const onlyDays = w.enabled !== false
  for (let i = 0; i < 8; i++) {
    const probe = new Date(at.getFullYear(), at.getMonth(), at.getDate() + i, h, m, 0, 0)
    if (probe.getTime() <= at.getTime()) continue
    const day = probe.getDay() === 0 ? 7 : probe.getDay()
    if (!onlyDays || days.includes(day)) return probe
  }
  return new Date(at)
}

const localIso = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`

/** 给页面看的开关状态。 */
/**
 * 某项任务的 cron 表达式：配了 cron 就用 cron，否则按老的 intervalSeconds 折成分钟级 cron。
 * 会话监听是 20 秒一轮，不在这里（cron 最小粒度是分钟）。
 */
export function cronOf(cfg, id) {
  const section = cfg?.[id] ?? (id === "router" ? cfg?.inspector : null) ?? {}
  if (String(section.cron ?? "").trim()) return String(section.cron).trim()
  if (id === "apiWatch") return "0 9-18/2 * * 1-5"
  const seconds = Number(
    section.intervalSeconds ??
      (id === "pickup" ? 1800 : id === "router" ? 60 : id === "mail" ? cfg?.mail?.pollSeconds ?? 300 : 300)
  )
  const minutes = Math.max(1, Math.round(seconds / 60))
  return minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`
}

export function listSchedules(cfg, state = {}) {
  const w = cfg?.workHours ?? {}
  const offUntil = String(w.offUntil ?? "")
  const paused = offUntil ? new Date(offUntil).getTime() > Date.now() : false
  const prw = cfg?.prWatch ?? {}
  const r = cfg?.router ?? cfg?.inspector ?? {}
  return [
    // 工作时间窗置顶（2026-12-10 用户拍板）：唯一的内置项，其余任务定义外置在 ~/.foreman/schedules/。
    {
      id: "workHours",
      label: "工作时间窗",
      // 这里 enabled 表示「现在允许运行」：闭嘴期间就是 false。
      enabled: !paused,
      intervalSeconds: 0,
      detail: `周${(w.days ?? [1, 2, 3, 4, 5]).map((d) => "一二三四五六日"[Number(d) - 1]).join("/")} ${w.start ?? "08:30"}–${w.end ?? "17:30"}`,
      lastAt: "",
      count: 0,
      lastResult: paused ? `闭嘴到 ${offUntil}` : inWorkHours(cfg) ? "当前在窗口内" : "当前不在窗口内",
      offUntil: paused ? offUntil : "",
      // 工作时间窗是个判断条件，没有可执行的轮次，所以不给「立即执行」。
      runnable: false,
      runLabel: "",
      running: false,
    },
    {
      id: "pickup",
      label: "我的工单自动接单",
      enabled: cfg?.pickup?.auto === true,
      cron: cronOf(cfg, "pickup"),
      executor: "script",
      script: scriptExecutor(cfg, "pickup"),
      nextAt: state.pickup?.nextAt || "",
      intervalSeconds: Number(cfg?.pickup?.intervalSeconds ?? 1800),
      detail: `筛选 open、指派给 ${cfg?.pickup?.me ?? "pickup.me"} 且带 ready-for-agent 的工单；候选写 Inbox，由 router agent 分配编码智能体`,
      lastAt: state.pickup?.lastPollAt || "",
      count: Number(state.pickup?.pollCount ?? 0),
      lastResult: state.pickup?.lastScanResult
        ?? (Number(state.pickup?.notifiedCount ?? 0) ? `累计入箱 ${Number(state.pickup.notifiedCount)} 条候选` : ""),
      runnable: true,
      runLabel: "立即扫描",
      running: state.pickup?.polling === true,
    },
    {
      id: "prWatch",
      label: "他人 PR 扫描",
      enabled: prw.enabled === true,
      cron: cronOf(cfg, "prWatch"),
      executor: "script",
      script: scriptExecutor(cfg, "prWatch"),
      nextAt: state.pr?.nextAt || "",
      intervalSeconds: Number(prw.intervalSeconds ?? 300),
      detail: "脚本扫描 open PR；候选与通知异常写入 Inbox，普通扫描完成回执跳过",
      lastAt: state.pr?.lastPollAt || "",
      count: Number(state.pr?.pollCount ?? 0),
      lastResult: Number(state.pr?.notifiedCount ?? 0) ? `累计通知 ${Number(state.pr.notifiedCount)} 次` : "",
      runnable: true,
      runLabel: "立即扫描",
      running: state.pr?.polling === true,
    },
    {
      id: "mail",
      label: "邮件轮询",
      enabled: cfg?.mail?.enabled === true,
      cron: cronOf(cfg, "mail"),
      executor: "script",
      script: scriptExecutor(cfg, "mail"),
      nextAt: state.mail?.nextAt || "",
      intervalSeconds: Number(cfg?.mail?.pollSeconds ?? 300),
      detail: `UI 验收回复按 [FM-…] 判定，普通回复按 [FM-SID:…] 路由；验收人 ${(cfg?.mail?.testers ?? []).length} 个${
        (cfg?.mail?.testers ?? []).some((e) => /^</.test(String(e))) ? "（含占位符，未生效）" : ""
      } · 不受工作时间窗限制`,
      lastAt: state.mail?.lastPollAt || "",
      count: Number(state.mail?.pollCount ?? 0),
      lastResult: state.mail?.lastResult || "",
      runnable: true,
      runLabel: "立即收信",
      running: state.mail?.polling === true,
    },
    {
      id: "router",
      label: "执行会话轮询",
      enabled: r.enabled !== false,
      cron: cronOf(cfg, "router"),
      executor: "script",
      script: scriptExecutor(cfg, "router"),
      nextAt: state.router?.nextAt || "",
      intervalSeconds: Number(r.intervalSeconds ?? 60),
      detail: `每 ${Math.round(Number(r.intervalSeconds ?? 60) / 60)} 分钟由代码轮询已登记执行会话；状态变化写 task.update，普通检查完成不写 Inbox · 不定时调用 Agent，不自动接单 · 不受工作时间窗限制`,
      lastAt: state.lastPollAt || "",
      count: Number(state.pollCount ?? 0),
      lastResult: state.lastPollResult ?? null,
      runnable: true,
      runLabel: "立即轮询",
      running: state.polling === true,
    },
    {
      id: "apiWatch",
      label: "存量接口变更巡检",
      enabled: cfg?.apiWatch?.enabled === true,
      cron: cronOf(cfg, "apiWatch"),
      executor: "script",
      script: scriptExecutor(cfg, "apiWatch"),
      nextAt: state.apiWatch?.nextAt || "",
      intervalSeconds: 0,
      detail: `定时扫各仓已合并 PR，diff 触及接口定义文件的候选交独立判官会话精判；确认改了存量接口出入参的发飞书群（${(cfg?.apiWatch?.chatIds ?? []).length} 个）· chatIds 在 config.json apiWatch 段配置`,
      lastAt: state.apiWatch?.lastPollAt || "",
      count: Number(state.apiWatch?.pollCount ?? 0),
      lastResult: state.apiWatch?.lastResult || "",
      runnable: true,
      runLabel: "立即检查",
      running: state.apiWatch?.polling === true,
    },
    {
      id: "mergeWatch",
      label: "合并目标巡检",
      enabled: cfg?.mergeWatch?.enabled !== false,
      cron: cronOf(cfg, "mergeWatch"),
      executor: "script",
      script: scriptExecutor(cfg, "mergeWatch"),
      nextAt: state.mergeWatch?.nextAt || "",
      intervalSeconds: 0,
      detail: "定时扫各仓已合并 PR，最近一次合并的 base 是 hotfix 分支则心跳目标记 hotfix，否则记 sit；供 teleagent 心跳脚本经 /api/teleagent/target 拉取 · 不受工作时间窗限制",
      lastAt: state.mergeWatch?.lastPollAt || "",
      count: Number(state.mergeWatch?.pollCount ?? 0),
      lastResult: state.mergeWatch?.lastResult || "",
      runnable: true,
      runLabel: "立即扫描",
      running: state.mergeWatch?.polling === true,
    },
    ...customScheduleRows(cfg, state),
  ]
}

function clockMinutes(value, label) {
  const text = String(value ?? "").trim()
  const m = /^(\d{2}):(\d{2})$/.exec(text)
  const hours = Number(m?.[1])
  const minutes = Number(m?.[2])
  if (!m || hours > 23 || minutes > 59) throw new Error(`${label}必须是有效的 HH:mm 时间`)
  return hours * 60 + minutes
}

function normalizeWorkHours(value, cfg) {
  const start = String(value.start ?? cfg.workHours?.start ?? "08:30").trim()
  const end = String(value.end ?? cfg.workHours?.end ?? "18:30").trim()
  const startAt = clockMinutes(start, "开始时间")
  const endAt = clockMinutes(end, "结束时间")
  if (startAt >= endAt) throw new Error("开始时间必须早于结束时间")
  const inputDays = value.days ?? cfg.workHours?.days ?? [1, 2, 3, 4, 5]
  if (!Array.isArray(inputDays) || inputDays.length === 0) throw new Error("工作日至少选择一天")
  const days = [...new Set(inputDays.map(Number))].sort((a, b) => a - b)
  if (days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) throw new Error("星期必须是 1（周一）到 7（周日）")
  return { days, start, end }
}

/**
 * 改开关与 cron：只动内存里的 cfg，返回新状态。
 * patch 每项可以是布尔（纯开关），也可以是对象：
 *   { router: { enabled: true, cron: "*\/10 * * * *" } }
 * enabled 省略表示只改 cron；cron 非法直接抛错，不落盘、不重排。
 * workHours 的开关语义是「临时闭嘴 / 恢复」，不是改工作时段本身。
 */
export function applySchedules(cfg, patch = {}, at = new Date()) {
  if (patch.inspector && !patch.router) patch = { ...patch, router: patch.inspector }
  const customIds = customAgentSchedules(cfg).map((item) => item.id)
  for (const id of [...SCHEDULE_IDS, ...customIds]) {
    if (!(id in patch)) continue
    const raw = patch[id]
    const obj = raw && typeof raw === "object" ? raw : { enabled: raw === true || raw === "true" }
    const custom = customAgentSchedules(cfg).find((item) => item.id === id)
    if ("cron" in obj && !["pickup", "prWatch", "mail", "router", "apiWatch", "mergeWatch"].includes(id) && !custom) throw new Error(`${id} 不是独立定时任务，没有 cron 可改`)
    const next = {}
    if ("enabled" in obj) next.enabled = obj.enabled === true || obj.enabled === "true"
    if ("cron" in obj) {
      const v = validateCron(obj.cron)
      if (!v.ok) throw new Error(`${id} 的 cron 不合法：${v.error}`)
      next.cron = v.expression
    }
    if ("script" in obj && !["pickup", "prWatch", "mail", "router"].includes(id)) throw new Error(`${id} 不是脚本执行器`)
    if ("agent" in obj && !custom) throw new Error(`${id} 不是 Agent 执行器`)
    if ("script" in obj) next.script = normalizeScriptExecutor(obj.script, cfg, id)
    if (custom) {
      // 自定义 Agent 任务只改开关、cron 与提示词；提示词不能改成空串。
      if ("enabled" in next) custom.enabled = next.enabled
      if ("cron" in next) custom.cron = next.cron
      if (obj.agent && "prompt" in obj.agent) {
        const prompt = typeof obj.agent.prompt === "string" ? obj.agent.prompt : null
        if (prompt === null || !prompt.trim()) throw new Error(`${id} 的 Agent 提示词不能为空`)
        custom.prompt = prompt
      }
      // cwd 可写在 agent.cwd 或顶层 cwd；空串 = 回到默认（脚本所在位置）。
      if (obj.agent && "cwd" in obj.agent) custom.cwd = agentScheduleCwd(obj.agent.cwd)
      else if ("cwd" in obj) custom.cwd = agentScheduleCwd(obj.cwd)
      continue
    }
    if (id === "pickup") {
      cfg.pickup = { ...(cfg.pickup ?? {}) }
      if ("enabled" in next) cfg.pickup.auto = next.enabled
      if ("cron" in next) cfg.pickup.cron = next.cron
      if ("script" in next) cfg.pickup.script = next.script
    } else if (id === "prWatch") {
      cfg.prWatch = { ...(cfg.prWatch ?? {}) }
      if ("enabled" in next) cfg.prWatch.enabled = next.enabled
      if ("cron" in next) cfg.prWatch.cron = next.cron
      if ("script" in next) cfg.prWatch.script = next.script
    } else if (id === "mail") {
      cfg.mail = { ...(cfg.mail ?? {}) }
      if ("enabled" in next) cfg.mail.enabled = next.enabled
      if ("cron" in next) cfg.mail.cron = next.cron
      if ("script" in next) cfg.mail.script = next.script
    } else if (id === "router") {
      cfg.router = { ...(cfg.router ?? {}) }
      if ("enabled" in next) cfg.router.enabled = next.enabled
      if ("cron" in next) cfg.router.cron = next.cron
      if ("script" in next) cfg.router.script = next.script
    } else if (id === "apiWatch") {
      cfg.apiWatch = { ...(cfg.apiWatch ?? {}) }
      if ("enabled" in next) cfg.apiWatch.enabled = next.enabled
      if ("cron" in next) cfg.apiWatch.cron = next.cron
      if ("script" in next) cfg.apiWatch.script = next.script
    } else if (id === "mergeWatch") {
      cfg.mergeWatch = { ...(cfg.mergeWatch ?? {}) }
      if ("enabled" in next) cfg.mergeWatch.enabled = next.enabled
      if ("cron" in next) cfg.mergeWatch.cron = next.cron
      if ("script" in next) cfg.mergeWatch.script = next.script
    } else if (id === "workHours") {
      if ("days" in obj || "start" in obj || "end" in obj) cfg.workHours = { ...(cfg.workHours ?? {}), ...normalizeWorkHours(obj, cfg) }
      if ("enabled" in next) cfg.workHours = { ...(cfg.workHours ?? {}), offUntil: next.enabled ? "" : localIso(nextWorkdayStart(cfg, at)) }
    }
  }
  if (cfg.inspector && cfg.router) cfg.inspector = cfg.router
  // 外置纪律：被改动的任务定义回写固定文件夹（文件是定义面；workHours 是内置项不落文件）。
  for (const id of Object.keys(patch)) {
    if (id === "inspector" || id === "workHours") continue
    if (BUILTIN_SCHEDULE_IDS.includes(id)) {
      const section = cfg[id] ?? {}
      writeScheduleFileDef({
        id,
        label: LANE_LABELS[id] ?? id,
        cron: cronOf(cfg, id),
        enabled: id === "pickup" ? section.auto === true : section.enabled === true,
        executor: "script",
        script: section.script ?? id,
      })
      continue
    }
    const custom = customAgentSchedules(cfg).find((item) => item.id === id)
    if (custom) {
      writeScheduleFileDef({
        id,
        label: custom.label || id,
        cron: custom.cron,
        enabled: custom.enabled !== false,
        executor: "agent",
        prompt: custom.prompt,
        cwd: custom.cwd ?? "",
        detail: custom.detail ?? "",
      })
    }
  }
  return listSchedules(cfg)
}
