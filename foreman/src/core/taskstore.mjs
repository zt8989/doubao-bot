// 显式 task 账本（2026-12-11）：一个 task 串多个 agent 会话与多张工单，带 memo。
// 动态变化的数据走 db，与 agent_inbox / agent_outbox 同库同风格（console.db，node:sqlite）。
// 这里只管账（增改查 + 关闭标记）；close 的串联执行（session archive / gitea closeIssue）
// 在 service 层逐条做、逐条容错，结果逐项回报。
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_tasks (
    name       TEXT PRIMARY KEY,
    memo       TEXT NOT NULL DEFAULT '',
    agents     TEXT NOT NULL DEFAULT '[]',
    issues     TEXT NOT NULL DEFAULT '[]',
    state      TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    closed_at  TEXT NOT NULL DEFAULT ''
  );
`

function parseList(text) {
  try {
    const arr = JSON.parse(text || "[]")
    return Array.isArray(arr) ? arr.map(String) : []
  } catch {
    return []
  }
}

function taskOf(row) {
  if (!row) return null
  return {
    name: row.name,
    memo: row.memo || "",
    agents: parseList(row.agents),
    issues: parseList(row.issues),
    state: row.state,
    createdAt: row.created_at,
    closedAt: row.closed_at || "",
  }
}

const cleanList = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? "").split(/[,，]+/)).map((x) => String(x ?? "").trim()).filter(Boolean))]

export class TaskStore {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") throw new Error("TaskStore 需要已打开的 node:sqlite DatabaseSync")
    this.db = db
    this.db.exec(SCHEMA)
  }

  new(name, { memo = "", issues = [], agents = [] } = {}) {
    const key = String(name ?? "").trim()
    if (!key) throw new Error("task 名称不能为空")
    if (!String(memo ?? "").trim()) throw new Error('task 必须携带 Goal：--memo "<一句话目标>" 不能为空')
    const now = new Date().toISOString()
    try {
      this.db.prepare(
        "INSERT INTO agent_tasks (name, memo, agents, issues, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
      ).run(key, String(memo ?? ""), JSON.stringify(cleanList(agents)), JSON.stringify(cleanList(issues)), now)
    } catch (e) {
      if (/UNIQUE/i.test(String(e?.message ?? ""))) throw new Error(`task 已存在：${key}`)
      throw e
    }
    return this.get(key)
  }

  get(name) {
    return taskOf(this.db.prepare("SELECT * FROM agent_tasks WHERE name = ?").get(String(name ?? "").trim()))
  }

  list({ state = "" } = {}) {
    const rows = state
      ? this.db.prepare("SELECT * FROM agent_tasks WHERE state = ? ORDER BY created_at DESC").all(String(state))
      : this.db.prepare("SELECT * FROM agent_tasks ORDER BY created_at DESC").all()
    return rows.map(taskOf)
  }

  memo(name, memo) {
    const t = this.get(name)
    if (!t) throw new Error(`没有这个 task：${name}`)
    this.db.prepare("UPDATE agent_tasks SET memo = ? WHERE name = ?").run(String(memo ?? ""), t.name)
    return this.get(t.name)
  }

  bind(name, { agent = "", issue = "" } = {}) {
    const t = this.#must(name)
    const agents = t.agents.includes(agent) ? t.agents : [...t.agents, agent].filter(Boolean)
    const issues = t.issues.includes(issue) ? t.issues : [...t.issues, issue].filter(Boolean)
    this.db.prepare("UPDATE agent_tasks SET agents = ?, issues = ? WHERE name = ?").run(JSON.stringify(agents), JSON.stringify(issues), t.name)
    return this.get(t.name)
  }

  unbind(name, { agent = "", issue = "" } = {}) {
    const t = this.#must(name)
    this.db.prepare("UPDATE agent_tasks SET agents = ?, issues = ? WHERE name = ?")
      .run(JSON.stringify(t.agents.filter((x) => x !== agent)), JSON.stringify(t.issues.filter((x) => x !== issue)), t.name)
    return this.get(t.name)
  }

  close(name) {
    const t = this.#must(name)
    this.db.prepare("UPDATE agent_tasks SET state = 'closed', closed_at = ? WHERE name = ?")
      .run(new Date().toISOString(), t.name)
    return this.get(t.name)
  }

  #must(name) {
    const t = this.get(name)
    if (!t) throw new Error(`没有这个 task：${name}`)
    return t
  }
}
