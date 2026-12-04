// 合并目标巡检：定时扫已合并 PR，按 base 分支决定 teleagent 心跳的下次目标——
// base 是 hotfix 分支 → 「跑hotfix」，其余合并 → 「跑sit」（last-merge-wins，持续语义）。
// 本文件只做确定性部分（列 PR、剥 base 前缀、账本去重、target 落 kv）；不做任何 agent 编排。
// 对外只喂 GET/POST /api/teleagent/target（consolehttp），油猴脚本倒计时到点时来拉。
import { Book } from "./book.mjs"
import { nowIso } from "./util.mjs"

const DEFAULTS_SHAPE = {
  enabled: true,
  repos: [],
  maxPages: 2,
}

function mergeWatchSection(cfg) {
  const raw = cfg.mergeWatch ?? {}
  return { ...DEFAULTS_SHAPE, ...raw }
}

// base 分支 → 心跳目标：hotfix 前缀（含 hotfix/x）→ hotfix，其余一律 sit。
// base 字段来自 mapPull（label 优先，形如 owner:branch 或 branch），剥掉 owner: 前缀再判。
export function targetOfBase(base) {
  const branch = String(base ?? "").split(":").pop().trim()
  return /^hotfix/i.test(branch) ? "hotfix" : "sit"
}

// 脚本执行器（Schedule mergeWatch）：一轮 = 列已合并 PR → 逐单打标 → 最新合并决定 target 落 kv。
export async function mergeWatchOnce(ctx, { force = false } = {}) {
  const { state, cfg, gitea, inbox, log } = ctx
  const section = mergeWatchSection(cfg)
  if (section.enabled === false && !force) return { ok: true, skipped: "disabled" }
  if (!gitea || typeof gitea.listPulls !== "function") throw new Error("gitea 缺少 listPulls，无法扫描合并 PR")
  if (typeof inbox?.saveScheduleSetting !== "function") throw new Error("inbox 缺少 saveScheduleSetting，无法落 teleagent target")
  state.mergeWatch ??= { lastPollAt: null, pollCount: 0, lastResult: "", polling: false }
  if (state.mergeWatch.polling) return { ok: true, skipped: "busy" }
  state.mergeWatch.polling = true
  try {
    // repos：配了用配的，没配 = 全部产品工程（同 apiWatch 口径）。
    const repoNames = (section.repos.length ? section.repos : (cfg.repos ?? []).map((r) => r.repo))
      .map((r) => String(r ?? "").trim()).filter(Boolean)
    const book = new Book(cfg.stateFile)
    // 新见的 merged PR 全部打标（历史首轮会一次扫完，target 取 mergedAt 最新那单，等价 last-merge-wins）。
    let fresh = 0
    let latest = null // { repo, number, title, url, base, mergedAt, target }
    for (const repo of repoNames) {
      for (let page = 1; page <= section.maxPages; page++) {
        const pulls = await gitea.listPulls(repo, { state: "closed", page })
        if (!Array.isArray(pulls) || !pulls.length) break
        for (const pr of pulls) {
          if (!pr?.merged || pr.number == null) continue
          const key = `${repo}#${pr.number}`
          if (book.prSeen[key]?.mergeCheckedAt) continue
          fresh++
          const base = String(pr.base ?? "")
          const record = {
            repo,
            number: pr.number,
            title: pr.title ?? "",
            url: pr.url ?? "",
            base,
            mergedAt: pr.mergedAt ?? "",
            target: targetOfBase(base),
          }
          book.markPrSeen(key, {
            mergeCheckedAt: nowIso(),
            merged: true,
            mergeBase: base,
            mergeTarget: record.target,
            repo,
            number: pr.number,
            title: record.title,
            url: record.url,
            author: pr.author ?? "",
            via: "mergewatch",
          })
          if (!latest || String(record.mergedAt) > String(latest.mergedAt)) latest = record
        }
        if (pulls.length < 20) break // 列表页到底（Gitea 默认每页 20 条左右，同 prWatch 口径）
      }
    }
    state.mergeWatch.lastPollAt = nowIso()
    state.mergeWatch.pollCount++
    if (latest) {
      const previous = inbox.scheduleSetting("teleagentTarget") ?? {}
      inbox.saveScheduleSetting("teleagentTarget", {
        target: latest.target,
        repo: latest.repo,
        pr: latest.number,
        title: latest.title,
        url: latest.url,
        base: latest.base,
        mergedAt: latest.mergedAt,
        at: nowIso(),
      })
      state.mergeWatch.lastResult = `最新合并 ${latest.repo}#${latest.number} → ${latest.base || "?"}，心跳目标 ${previous.target ?? "(无)"} → ${latest.target}`
      log?.(`合并目标巡检：${state.mergeWatch.lastResult}`)
    } else {
      state.mergeWatch.lastResult = "本轮无新合并，心跳目标不变"
    }
    return { ok: true, scanned: fresh, processed: latest ? 1 : 0, inbox: false }
  } finally {
    state.mergeWatch.polling = false
  }
}
