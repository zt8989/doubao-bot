// router agent：接收未定向消息、巡检、接单与异常分派；Foreman 只负责持久投递和会话轮换。
import { Book } from "../book.mjs"
import { agentExecutor } from "./executors.mjs"
import { builtinAgentPromptPath } from "../builtin-prompts.mjs"
import { runtimeEnvSection } from "../prompts.mjs"

// 子智能体分配协议：编码/审查全部经由 foreman 工作会话（yolo，开工不受审批阻塞，收工自动通知 router）。
// 提示词一律正面表述：只写「用什么、怎么用」，反面清单留在本注释备查——
// CreateSession 子会话是 build 权限模式（每个改动都要审批，2026-11-27 实测卡死）；
// Agent 工具子代理一次性，审查-修复循环无法跨轮续说。
// 任务包写文件传 --task-file；delivered 会话无 --cwd，任务包必须自带 worktree 绝对路径。
function agentProtocol() {
  const coder = builtinAgentPromptPath("coder")
  const reviewer = builtinAgentPromptPath("reviewer")
  const researcher = builtinAgentPromptPath("researcher")
  const acceptance = builtinAgentPromptPath("acceptance")
  return [
    "## 子智能体分配协议（编码/审查/调研/验收全部经由 foreman 工作会话完成）",
    "",
    "你只编排不执行：编码、审查与调研一律在 foreman 开的独立工作会话里进行——yolo 权限开工顺滑、工作目录随会话就位、收工结论自动回投你的收件箱，你在本会话专注分诊、派单、汇总与回话：",
    "",
    "1. 任务包先写成文件（绝对路径）：工单键与链接、正文与验收标准、涉及工程及基线——含各工程 worktree 绝对路径与工作分支、补充约束；审查会话的则给 PR 列表与测试报告；调研会话的写清要回答的问题、线索（工单/PR/图片等素材的文件路径）与详略要求。",
    `2. 开编码会话：\`foreman session open --role coder --issue <owner/repo>#<单号> --repo <worktree 绝对路径> --task-file <任务包绝对路径>\`（coder 岗位提示词：${coder}，foreman 自动装配，工作目录就是 --repo）。`,
    `3. 开审查会话：同上把 --role 换成 reviewer（reviewer 岗位提示词：${reviewer}）；审查只读，不需要 worktree——用 --cwd 指到仓库主目录（或任一现成目录）即可。`,
    `4. 开调研会话：同上把 --role 换成 researcher（researcher 岗位提示词：${researcher}，只读调研不改码；结论收工自动回投）。`,
    `5. 开验收会话：sit 合并后用 --role acceptance 跑全量测试（acceptance 岗位提示词：${acceptance}，--cwd 指 sit 所在主仓目录）。它是唯一允许跑全量的岗位；同一时刻至多一个验收会话，多个合并排队串行，验收全绿后才能 clean 关单。`,
    "6. 会话收工时你会收到【工作会话状态变化】连同结论原文：结论一律进 Inbox、投给该会话的发起方——你开的会话（如 coordinator）投给你，coordinator 下属会话投给 coordinator 由它汇总（定时轮询兜底；task report 主动回投已取消，同一轮结论只到一份）。等待结论期间优先响应新任务与用户消息。",
    "7. 修复循环：审查有阻断时，把审查 JSON 原文用 `foreman steer <会话名> --text \"<审查意见>\"` 续给原编码会话逐项修复；修完再开新的审查会话复审。验收有失败时同理，把验收报告续给原编码会话修复，修完重开验收会话复跑全量。",
    "8. 同一工单全程复用同一条编码会话（用 steer 续说保持上下文），结论链路完整可追溯。",
    "9. 会话清单与实时状态看 `foreman tasks --json`；open/steer 返回 blocked 说明目标会话正被占用或等待，按报错指引解除后重发即可。",
  ].join("\n")
}

function stamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z").replace("T", "-")
}

// 保留旧导出名作内部兼容；周期消息只含巡检指令，不再读取账本或注入历史清单。
export async function inspectionSnapshot() {
  return [
    "本轮先执行 `foreman tasks --json`，只使用这次 sessions 树与 summary 的实时结果，不沿用此前轮次的数据或清单。节点 state 是会话 running/idle/gone/unknown，issueState 仅作归属、容量和清理元数据。状态处理由你决策，不机械重派。",
    "分别统计：未收口 X=summary.unresolvedIssues（合计上限 2，handed 占槽）；真实运行 N=编码节点 state=running，工单号取节点 issueKey，编排/router 不算编码执行；PR 待验收/合并 P=summary.prOpenIssues。8/2 不是 8 个正在运行，unknown 不得猜测。满额禁止 run/pickup/hand/orch start/dispatch；dry-run 仅看候选优先级。",
    "已收口仅指 issueState=done/cleaned，不代表工作区或会话已清理。clean --all 只对终态做幂等检查，working/pr-open/failed 等非终态不得清理；cleaned/keys 是候选数，不是实际清理数。无 notes 删除或归档证据时只报“终态清理检查完成，未误清理非终态任务”。",
    "汇报仅写：在飞 X/2（其中 PR 待验收/合并 P 个）、真实运行 N 个及工单号、本轮状态变化/实际动作、异常；无变化用一句话，不复述历史清单和规则。",
  ].join("\n")
}

function routerConfig(cfg) {
  return cfg.router ?? cfg.inspector ?? {}
}

function routerRecord(book) {
  return book.data.router ?? book.data.inspector ?? {}
}

function saveRouterRecord(book, value) {
  // inspector 仅作旧账本兼容；新读取一律优先 router。
  book.data.router = value
  book.data.inspector = value
}

async function deliver(ctx, rec, text, { now, action, reason = "", scheduled = false, mode = "queue" }) {
  const { cfg, session } = ctx
  const book = new Book(cfg.stateFile)
  let convId = rec?.convId ?? ""
  let name = rec?.name ?? ""
  if (action === "created") {
    name = `foreman-router-${stamp(now)}`
    const projectDir = String(routerConfig(cfg).projectDir ?? cfg.deliver?.projectDir ?? "").trim()
    // 运行环境现采现注：飞书/微信通道状态与回投目标随配置即时生效，服务免重启。
    const f = cfg?.feishu ?? {}
    const w = cfg?.wechat ?? {}
    const env = runtimeEnvSection({
      feishu: f?.enabled
        ? { enabled: true, appId: f.appId, groups: f.groups, botOpenId: ctx.feishu?.botOpenId ?? f.botOpenId ?? "", running: ctx.feishu?.view?.()?.running }
        : { enabled: false },
      wechat: w?.enabled
        ? { enabled: true, running: ctx.wechat?.view?.()?.running, loggedIn: ctx.wechat?.view?.()?.loginState === "ok" }
        : { enabled: false },
    })
    const first = [
      agentExecutor(cfg).prompt,
      projectDir ? `监控项目目录：${projectDir}` : "",
      agentProtocol(),
      env,
      rec?.convId ? `上一条 router agent 会话 ${rec.convId} 已连续 24 小时未成功接收消息；你接替它，不假定旧会话仍可用。` : "",
      scheduled
        ? "这是首次巡检任务，请按上面的职责开始检查。"
        : "这是初始化确认：收到后回一句确认（例如「已就绪，待命」），然后待命等待任务消息；巡检、派工等动作由后续任务消息逐条驱动。",
      text,
    ].filter(Boolean).join("\n\n")
    const opened = await session.openNew({ name, prompt: first, noWait: true })
    convId = String(opened?.convId ?? "").trim()
    if (!convId) throw new Error("新建 router agent 会话成功返回但没有 convId")
  } else {
    // 投递口径（2026-12-09 用户规矩）：只有用户发的消息走 steer（插进当前轮，router 在跑也能
    // 立刻看到）；foreman 自己的事件（task.update/notice/schedule/hand…）一律 queue 排队，
    // 不打断 router 手头的编排。载体没有 steer 时退回 queue（行为兜底，不因载体差异断链）。
    if (mode === "steer" && typeof session.steer === "function") await session.steer(convId, text)
    else await session.queue(convId, text)
  }

  const at = now.toISOString()
  const previous = routerRecord(book)
  const history = action === "created" && previous.convId
    ? [...(previous.history ?? []), { convId: previous.convId, name: previous.name ?? "", lastSentAt: previous.lastSentAt ?? "" }].slice(-20)
    : previous.history ?? []
  saveRouterRecord(book, {
    ...previous,
    convId,
    name,
    createdAt: action === "created" ? at : previous.createdAt ?? at,
    lastAttemptAt: at,
    lastSentAt: at,
    failingSince: "",
    sendCount: Number(previous.sendCount ?? 0) + 1,
    error: "",
    history,
  })
  book.record(name, {
    convId,
    kind: "router",
    role: "router",
    notify: false,
    createdAt: action === "created" ? at : previous.createdAt ?? at,
    lastRouteAt: at,
  })
  book.save()
  return { ok: true, action, ...(reason ? { reason } : {}), convId, name, sentAt: at }
}

export async function routerOnce(ctx, { now = new Date(), force = false, notice = "", notices = null, scheduled = null, mode = "queue" } = {}) {
  const runtime = ctx.state?.router ?? ctx.state?.inspector ?? (ctx.state ? (ctx.state.router = {}) : {})
  if (runtime.running) return { ok: true, skipped: "busy" }
  runtime.running = true
  const book = new Book(ctx.cfg.stateFile)
  const rec = routerRecord(book)
  try {
    if (routerConfig(ctx.cfg).enabled === false && !force) return { ok: true, skipped: "disabled" }
    if (typeof ctx.session?.openNew !== "function" || typeof ctx.session?.queue !== "function") {
      throw new Error("会话适配器缺少 openNew/queue，无法投递 router agent")
    }
    const staleMs = Number(routerConfig(ctx.cfg).recreateAfterHours ?? 24) * 3600000
    const lastSent = Date.parse(rec.lastSentAt ?? "")
    const failingSince = Date.parse(rec.failingSince ?? "")
    const createdAt = Date.parse(rec.createdAt ?? "")
    const idleSince = Number.isFinite(lastSent) ? lastSent : Number.isFinite(failingSince) ? failingSince : createdAt
    const stale = Boolean(rec.convId) && Number.isFinite(idleSince) && now.getTime() - idleSince >= staleMs
    const action = !rec.convId || stale ? "created" : "queued"
    const noticeList = notices === null
      ? [String(notice ?? "").trim()].filter(Boolean)
      : notices.map((item) => String(item ?? "").trim()).filter(Boolean)
    const includeScheduled = scheduled === null ? noticeList.length === 0 : scheduled === true
    const sections = []
    if (includeScheduled) {
      sections.push([
        "【Foreman · router agent · 按需巡检】",
        await inspectionSnapshot(ctx),
      ].join("\n\n"))
    }
    sections.push(...noticeList)
    const text = sections.join("\n\n")
    const out = await deliver(ctx, rec, text, { now, action, reason: stale ? "stale-24h" : "", scheduled: includeScheduled, mode })
    runtime.lastAt = out.sentAt
    runtime.count = Number(runtime.count ?? 0) + 1
    runtime.lastResult = out
    ctx.log?.(`router agent：${action === "created" ? "新建" : "复用"}会话 ${out.convId}，消息投递成功`)
    return out
  } catch (e) {
    const at = now.toISOString()
    const failed = new Book(ctx.cfg.stateFile)
    const previous = routerRecord(failed)
    // 目标会话已不存在（载体切换/会话被清/TUI 退出）时立刻清掉死绑定：下一轮重试直接新建，
    // 不用干等 recreateAfterHours 的 24h stale——2026-11-23 切 zcode 载体时实测踩过。
    const targetMissing =
      e?.code === "session_missing" ||
      e?.code === "agent_gone" ||
      /侧边栏里没有任务|没找到这个会话|账本里没有会话/.test(String(e?.message ?? ""))
    saveRouterRecord(failed, {
      ...previous,
      ...(targetMissing ? { convId: "", name: "" } : {}),
      lastAttemptAt: at,
      failingSince: previous.failingSince || at,
      error: e.message,
    })
    failed.save()
    const out = { ok: false, error: e.message, convId: rec.convId ?? "", lastSentAt: rec.lastSentAt ?? "" }
    runtime.lastResult = out
    ctx.log?.(`router agent 消息投递失败：${e.message}`)
    return out
  } finally {
    runtime.running = false
  }
}
