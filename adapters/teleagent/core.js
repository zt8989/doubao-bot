// TeleAgent 适配器的纯逻辑层：不依赖 opencli / 浏览器，可在 Node 里直接跑单测。
// 站点：https://agent.teleai.com.cn/teleagent（云端 Windows 智能体）。
//
// 契约（登录态探察结果）：
// - 会话/状态：GET /teleagent-ups/task/sessions?instance_id=&scope=all&limit=64（after 游标分页）
// - 会话历史：GET /teleagent-ups/task/entries?instance_id=&resource_id=&history_id=&limit=64
//   正向（after）取旧到新；反向（before=checkpoint+1）取最新一页；单页 limit 上限 64。
// - 实例列表：GET /teleagent-manager/v1/instance/list（data[].id）
// - 鉴权：Chrome 登录态；same-origin fetch 带 X-Token（cookie operationToken / x-token）。

export const SITE_HOST = 'agent.teleai.com.cn';
export const APP_URL = 'https://agent.teleai.com.cn/teleagent';
export const LOGIN_PATH_MARK = '/meter/teleagent-login';
export const UPS_BASE = '/teleagent-ups/task';
export const INSTANCE_LIST_PATH = '/teleagent-manager/v1/instance/list';
export const SESSIONS_PAGE_LIMIT = 64;
export const ENTRIES_PAGE_LIMIT = 64;

export const STATUS_VALUES = ['running', 'completed', 'failed', 'paused', 'needs_intervention', 'pending_sync'];

export class TeleagentError extends Error {
  constructor(message, { code = 'command_error', status = 0 } = {}) {
    super(message);
    this.name = 'TeleagentError';
    this.code = code;
    this.status = status;
  }
}

export const text = (value) => (value == null ? '' : String(value));

export function seqOf(value) {
  const s = text(value).trim();
  return /^\d+$/.test(s) ? BigInt(s) : 0n;
}

export function compareSeq(a, b) {
  const x = seqOf(a);
  const y = seqOf(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function formatTimestamp(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString();
}

// UPS 的 sessions item 各字段：state 有值优先；否则 finish（stop 等）视为已完成。
export function deriveStatus(item) {
  const state = text(item?.state).trim().toLowerCase();
  if (STATUS_VALUES.includes(state)) return state;
  if (state === 'cancelling') return 'running';
  if (state === 'idle') return 'completed';
  if (state) return state;
  const finish = text(item?.finish).trim().toLowerCase();
  if (finish === 'stop' || finish === 'length' || finish === 'end_turn' || finish === 'stop_sequence') {
    return 'completed';
  }
  if (finish === 'tool-calls' || finish === 'tool_calls') return 'completed';
  if (finish) return finish;
  return 'unknown';
}

export function mapSession(item) {
  if (!item || typeof item !== 'object') return null;
  const id = text(item.resource_id || item.id).trim();
  if (!id) return null;
  return {
    id,
    title: text(item.title),
    status: deriveStatus(item),
    state: text(item.state),
    finish: text(item.finish),
    parentId: text(item.parent_id),
    historyId: text(item.history_id),
    workspaceId: text(item.workspace_id),
    workspaceName: text(item.workspace_name),
    path: text(item.path),
    checkpoint: item.checkpoint == null ? '' : text(item.checkpoint),
    restricted: Boolean(item.restricted),
    archived: Boolean(item.archived),
    pinned: Boolean(item.pinned),
    createdAt: formatTimestamp(item.created_at),
    updatedAt: formatTimestamp(item.updated_at),
    createdMs: Number(item.created_at) || 0,
    updatedMs: Number(item.updated_at) || 0,
  };
}

export function resolveSession(sessions, query, label = '会话') {
  const wanted = text(query).trim();
  if (!wanted) throw new TeleagentError(`${label} id 不能为空`, { code: 'argument_error' });
  const list = Array.isArray(sessions) ? sessions : [];
  const exact = list.find((s) => s.id === wanted);
  if (exact) return exact;
  const prefix = list.filter((s) => s.id.startsWith(wanted));
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) {
    throw new TeleagentError(
      `${label} id 前缀 "${wanted}" 命中 ${prefix.length} 条，请写完整 id：${prefix.slice(0, 5).map((s) => s.id).join(', ')}`,
      { code: 'command_error' },
    );
  }
  throw new TeleagentError(`找不到${label} "${wanted}"`, { code: 'not_found' });
}

// 解析 entries 的 payload（UPS 把每条 payload 存成 JSON 字符串）。
export function parseEntries(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object' || item.restricted) continue;
    let payload = item.payload;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        continue;
      }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    out.push({
      sequence: text(item.sequence),
      anchor: text(item.anchor),
      payload,
    });
  }
  out.sort((a, b) => compareSeq(a.sequence, b.sequence));
  return out;
}

// 从 entries 里还原助手文本消息：按 message_id 归并 kind=text 的 part，顺序按首次出现的 sequence。
export function extractAssistantTexts(items) {
  const entries = parseEntries(items);
  const roles = new Map();
  for (const entry of entries) {
    const p = entry.payload;
    if (p.type === 'message' && p.message_id) roles.set(text(p.message_id), text(p.role));
  }

  const groups = new Map();
  const order = [];
  for (const entry of entries) {
    const p = entry.payload;
    if (p.type !== 'part' || p.kind !== 'text') continue;
    const messageId = text(p.message_id);
    const t = text(p.text);
    if (!messageId || !t) continue;
    let group = groups.get(messageId);
    if (!group) {
      group = {
        messageId,
        role: roles.get(messageId) ?? '',
        firstSequence: entry.sequence,
        parts: [],
      };
      groups.set(messageId, group);
      order.push(group);
    }
    group.parts.push({ sequence: entry.sequence, partId: text(p.part_id), text: t });
  }

  order.sort((a, b) => compareSeq(a.firstSequence, b.firstSequence));
  return order.map((group) => {
    // 同 part_id 的重复条目（流式覆盖）只留最后一条；不同 part 按 sequence 拼接。
    const byPart = new Map();
    for (const part of group.parts) {
      const key = part.partId || `seq:${part.sequence}`;
      byPart.set(key, part);
    }
    const parts = [...byPart.values()].sort((a, b) => compareSeq(a.sequence, b.sequence));
    return {
      messageId: group.messageId,
      role: group.role,
      text: parts.map((p) => p.text).join(''),
      sequence: group.firstSequence,
    };
  });
}

export function assistantTextMessages(items) {
  return extractAssistantTexts(items)
    .filter((m) => m.role === 'assistant')
    .filter((m) => m.text.trim());
}

export function latestAssistantText(items) {
  const list = assistantTextMessages(items);
  return list.length ? list[list.length - 1].text : '';
}

export function allAssistantText(items) {
  return assistantTextMessages(items)
    .map((m) => m.text)
    .join('\n\n---\n\n');
}

export function entriesQuery({ instanceId, session, before = '', after = '', limit = ENTRIES_PAGE_LIMIT } = {}) {
  const params = new URLSearchParams();
  params.set('instance_id', text(instanceId));
  params.set('resource_id', text(session?.id));
  params.set('history_id', text(session?.historyId));
  params.set('limit', String(limit));
  if (before !== '' && before != null) params.set('before', text(before));
  if (after !== '' && after != null) params.set('after', text(after));
  return params.toString();
}

export function sessionsQuery({ instanceId, after = '', limit = SESSIONS_PAGE_LIMIT } = {}) {
  const params = new URLSearchParams();
  params.set('instance_id', text(instanceId));
  params.set('scope', 'all');
  params.set('limit', String(limit));
  if (after !== '' && after != null) params.set('after', text(after));
  return params.toString();
}

// 反向取最新 entries 时的起始游标：checkpoint + 1（before 语义是不含该 sequence）。
export function latestEntriesCursor(session) {
  const cp = seqOf(session?.checkpoint);
  return cp > 0n ? (cp + 1n).toString() : '';
}

export function nextCursor(response, mode = 'after', previous = undefined) {
  if (!response || !response.has_more) return null;
  const raw = response.next_cursor;
  if (raw == null || String(raw).trim() === '') return null;
  const next = String(raw);
  if (previous !== undefined && previous !== null && previous !== '') {
    if (mode === 'after' && seqOf(next) <= seqOf(previous)) return null;
    if (mode === 'before' && seqOf(next) >= seqOf(previous)) return null;
  }
  return next;
}

export function parsePrompt(prompt) {
  const value = text(prompt).trim();
  if (!value) throw new TeleagentError('提示词不能为空', { code: 'argument_error' });
  return value;
}

export function isLoginUrl(url) {
  return text(url).includes(LOGIN_PATH_MARK);
}

export function isAppUrl(url) {
  try {
    const u = new URL(text(url));
    return u.hostname === SITE_HOST && u.pathname.startsWith('/teleagent');
  } catch {
    return false;
  }
}

export function sortSessionsNewestFirst(sessions) {
  return [...sessions].sort((a, b) => (b.updatedMs || 0) - (a.updatedMs || 0) || b.createdMs - a.createdMs);
}

// 从新旧会话快照里挑出刚创建的新会话（根会话、created_at 不早于开始时间）。
export function pickNewSession(beforeSessions, afterSessions, startedAtMs) {
  const beforeIds = new Set((beforeSessions ?? []).map((s) => s.id));
  const threshold = Number(startedAtMs) > 0 ? Number(startedAtMs) - 10000 : 0;
  const fresh = (afterSessions ?? []).filter(
    (s) => s && !beforeIds.has(s.id) && !s.parentId && (s.createdMs || 0) >= threshold,
  );
  fresh.sort((a, b) => b.createdMs - a.createdMs || b.updatedMs - a.updatedMs);
  return fresh[0] ?? null;
}

export function promptDelivered(entries, prompt) {
  const wanted = text(prompt).trim();
  if (!wanted) return false;
  const head = wanted.slice(0, 80);
  for (const entry of parseEntries(entries)) {
    const p = entry.payload;
    if (p.type === 'part' && p.kind === 'text' && text(p.text).includes(head)) return true;
  }
  return false;
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
