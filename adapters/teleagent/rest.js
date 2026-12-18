// TeleAgent 适配器的共享实现层：复用 Chrome 登录态（Strategy.COOKIE），
// 在页面上下文里同源 fetch UPS / 实例管理接口；下发任务驱动页面输入框。
// 不保存、不回显任何凭据；令牌由 Chrome cookie 提供。
import {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  EmptyResultError,
} from '@jackwener/opencli/errors';
import {
  APP_URL,
  ENTRIES_PAGE_LIMIT,
  SESSIONS_PAGE_LIMIT,
  SITE_HOST,
  TeleagentError,
  UPS_BASE,
  INSTANCE_LIST_PATH,
  allAssistantText,
  latestAssistantText,
  latestEntriesCursor,
  parseEntries,
  assistantTextMessages,
  mapSession,
  nextCursor,
  parsePrompt,
  pickNewSession,
  promptDelivered,
  resolveSession,
  sessionsQuery,
  entriesQuery,
  sortSessionsNewestFirst,
  text,
  isLoginUrl,
  isAppUrl,
  compareSeq,
  errorMessage,
} from './core.js';

export * from './core.js';

export const siteHost = () => SITE_HOST;
export const AUTH_HINT =
  '请在 Chrome 中打开 https://agent.teleai.com.cn/teleagent 完成一次登录后重试；本适配器复用 Chrome 登录态，不保存任何凭据。';

const CLI_ERROR_NAMES = new Set([
  'CliError',
  'ArgumentError',
  'AuthRequiredError',
  'CommandExecutionError',
  'ConfigError',
  'TimeoutError',
  'EmptyResultError',
  'SessionBusyError',
  'BrowserConnectError',
]);

function toCliError(label, error) {
  if (error && CLI_ERROR_NAMES.has(error.name)) return error;
  if (error instanceof TeleagentError) {
    switch (error.code) {
      case 'argument_error':
        return new ArgumentError(error.message);
      case 'auth_required':
        return new AuthRequiredError(SITE_HOST, error.message, AUTH_HINT);
      case 'not_found':
      case 'empty_result':
        return new EmptyResultError(`teleagent ${label}`, error.message);
      default:
        return new CommandExecutionError(error.message);
    }
  }
  return new CommandExecutionError(`teleagent ${label} 失败：${errorMessage(error)}`);
}

// 浏览器命令的 func 签名是 (page, args)；统一把异常归一成 opencli 错误。
export const browserCommand = (label, fn) => async (page, args = {}) => {
  try {
    return await fn(page, args ?? {});
  } catch (error) {
    throw toCliError(label, error);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 注入页面上下文的同源请求助手：令牌从 cookie 读取，错误返回结构化标记。
const API_PREAMBLE = `
  const __taCookie = (name) => {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  };
  const __taToken = () => __taCookie('operationToken') || __taCookie('x-token');
  const __taFetchJson = async (path, options = {}) => {
    const token = __taToken();
    if (!token) return { __authRequired: true, message: '未找到 Chrome 登录态令牌（operationToken / x-token）' };
    const headers = { ...(options.headers || {}), 'X-Token': token };
    if (options.body) headers['Content-Type'] = 'application/json';
    let resp;
    try {
      resp = await fetch(path, { ...options, headers, credentials: 'include' });
    } catch (e) {
      return { __networkError: String((e && e.message) || e) };
    }
    const raw = await resp.text();
    if (resp.status === 401 || resp.status === 403) {
      return { __authRequired: true, status: resp.status, message: raw.slice(0, 300) };
    }
    if (!resp.ok) {
      return { __httpError: resp.status, message: raw.slice(0, 300) };
    }
    try {
      return { __ok: true, data: JSON.parse(raw) };
    } catch {
      return { __invalidJson: true, status: resp.status, message: raw.slice(0, 200) };
    }
  };
`;

async function readUrl(page) {
  try {
    return text(await page.evaluate('String(window.location.href)'));
  } catch {
    return '';
  }
}

export async function ensureOnApp(page) {
  let url = await readUrl(page);
  if (isLoginUrl(url)) {
    throw new TeleagentError('Chrome 当前停在 TeleAgent 登录页', { code: 'auth_required' });
  }
  if (!isAppUrl(url)) {
    await page.goto(APP_URL);
    await sleep(1500);
    url = await readUrl(page);
    if (isLoginUrl(url)) {
      throw new TeleagentError('Chrome 当前停在 TeleAgent 登录页', { code: 'auth_required' });
    }
  }
  const token = await page.evaluate(`(() => { ${API_PREAMBLE} return __taToken(); })()`);
  if (!token) {
    throw new TeleagentError('Chrome 没有 TeleAgent 登录态', { code: 'auth_required' });
  }
  return url;
}

async function apiGet(page, path) {
  const result = await page.evaluate(
    `(async () => { ${API_PREAMBLE} return await __taFetchJson(${JSON.stringify(path)}); })()`,
  );
  if (!result || typeof result !== 'object') {
    throw new TeleagentError('TeleAgent 接口返回为空或格式异常', { code: 'command_error' });
  }
  if (result.__authRequired) {
    throw new TeleagentError(
      `TeleAgent 登录态无效或已过期${result.status ? `（HTTP ${result.status}）` : ''}${result.message ? `：${text(result.message).slice(0, 160)}` : ''}`,
      { code: 'auth_required' },
    );
  }
  if (result.__networkError) {
    throw new TeleagentError(`TeleAgent 接口网络异常：${text(result.__networkError)}`, { code: 'command_error' });
  }
  if (result.__httpError) {
    throw new TeleagentError(
      `TeleAgent 接口请求失败（HTTP ${result.__httpError}）：${text(result.message).slice(0, 200)}`,
      { code: 'command_error', status: result.__httpError },
    );
  }
  if (result.__invalidJson) {
    throw new TeleagentError(
      `TeleAgent 接口返回非 JSON（HTTP ${result.status}）：${text(result.message).slice(0, 160)}`,
      { code: 'command_error', status: result.status },
    );
  }
  return result.data;
}

// 解析当前账号的云端实例 id：实例列表接口优先，localStorage 的 opencowork-target 键兜底。
export async function resolveInstanceId(page, explicit = '') {
  const want = text(explicit).trim();
  if (want) return want;

  try {
    const payload = await apiGet(page, INSTANCE_LIST_PATH);
    const list = Array.isArray(payload) ? payload : payload?.data;
    if (Array.isArray(list)) {
      const hit = list.find((item) => item && text(item.id).trim());
      if (hit) return text(hit.id).trim();
    }
  } catch (error) {
    // 实例列表失败不致命：登录态问题由下一次 API 调用统一报错；这里尝试 localStorage 兜底。
    if (error instanceof TeleagentError && error.code === 'auth_required') throw error;
  }

  const fromStorage = await page.evaluate(`(() => {
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i) || '';
        if (!key.startsWith('opencowork-target:')) continue;
        const meta = JSON.parse(key.slice('opencowork-target:'.length));
        if (meta && meta.instanceId) return String(meta.instanceId);
      }
    } catch {}
    return '';
  })()`);
  if (text(fromStorage).trim()) return text(fromStorage).trim();
  throw new TeleagentError('未找到 TeleAgent 云端实例：请在页面确认已登录并已分配云电脑', { code: 'command_error' });
}

// 拉取会话：默认翻完所有页，按 updated_at 倒序返回。
export async function fetchSessions(
  page,
  { instanceId, limit = 0, includeSubagents = true, includeArchived = true } = {},
) {
  const all = [];
  const seen = new Set();
  let cursor = '';
  for (let pageNo = 0; pageNo < 100; pageNo += 1) {
    const query = sessionsQuery({ instanceId, after: cursor, limit: SESSIONS_PAGE_LIMIT });
    const res = await apiGet(page, `${UPS_BASE}/sessions?${query}`);
    if (!res || !Array.isArray(res.items)) {
      throw new TeleagentError('UPS /sessions 响应格式异常：items 必须是数组', { code: 'command_error' });
    }
    for (const item of res.items) {
      const mapped = mapSession(item);
      if (!mapped || seen.has(mapped.id)) continue;
      seen.add(mapped.id);
      if (!includeSubagents && mapped.parentId) continue;
      if (!includeArchived && mapped.archived) continue;
      all.push(mapped);
      if (limit > 0 && all.length >= limit) return sortSessionsNewestFirst(all);
    }
    const next = nextCursor(res, 'after', cursor);
    if (!next) break;
    cursor = next;
  }
  return sortSessionsNewestFirst(all);
}

export async function fetchSession(page, query, { instanceId } = {}) {
  const sessions = await fetchSessions(page, { instanceId, includeSubagents: true, includeArchived: true });
  return resolveSession(sessions, query, '会话');
}

async function fetchEntriesForward(page, { instanceId, session, maxPages = 200 } = {}) {
  const items = [];
  const seen = new Set();
  let cursor = '';
  for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
    const query = entriesQuery({
      instanceId,
      session,
      after: cursor,
      limit: ENTRIES_PAGE_LIMIT,
    });
    const res = await apiGet(page, `${UPS_BASE}/entries?${query}`);
    if (!res || !Array.isArray(res.items)) {
      throw new TeleagentError('UPS /entries 响应格式异常：items 必须是数组', { code: 'command_error' });
    }
    for (const item of res.items) {
      const key = text(item?.sequence) || text(item?.anchor);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      items.push(item);
    }
    const next = nextCursor(res, 'after', cursor);
    if (!next) break;
    cursor = next;
  }
  items.sort((a, b) => compareSeq(a?.sequence, b?.sequence));
  return items;
}

// 从最新一页往回翻：默认只翻到「最后一条助手文本 + 它前面的用户消息」为止；
// wantAll 时翻完全部历史。
async function fetchEntriesBackward(page, { instanceId, session, maxPages = 4, wantAll = false } = {}) {
  const start = latestEntriesCursor(session);
  if (!start) {
    return fetchEntriesForward(page, { instanceId, session, maxPages: wantAll ? 200 : maxPages });
  }
  const items = [];
  const seen = new Set();
  let before = start;
  const pageLimit = wantAll ? 200 : maxPages;
  for (let pageNo = 0; pageNo < pageLimit; pageNo += 1) {
    const query = entriesQuery({
      instanceId,
      session,
      before,
      limit: ENTRIES_PAGE_LIMIT,
    });
    const res = await apiGet(page, `${UPS_BASE}/entries?${query}`);
    if (!res || !Array.isArray(res.items)) {
      throw new TeleagentError('UPS /entries 响应格式异常：items 必须是数组', { code: 'command_error' });
    }
    for (const item of res.items) {
      const key = text(item?.sequence) || text(item?.anchor);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      items.push(item);
    }
    if (!res.has_more) break;
    const next = nextCursor(res, 'before', before);
    if (!next) break;
    before = next;

    if (!wantAll) {
      // 已看到最后一条助手文本，并确认它前面对应的用户消息也在手里 → 足够回答「取回结果」。
      const textsFound = assistantTextMessages(items);
      if (textsFound.length > 0) {
        const last = textsFound[textsFound.length - 1];
        const entries = parseEntries(items);
        const hasHeader = entries.some(
          (e) => e.payload.type === 'message' && e.payload.role === 'assistant' && e.payload.message_id === last.messageId,
        );
        const hasEarlierUser = entries.some(
          (e) =>
            e.payload.type === 'message' &&
            e.payload.role === 'user' &&
            compareSeq(e.sequence, last.sequence) < 0,
        );
        if (hasHeader && hasEarlierUser) break;
      }
    }
  }
  items.sort((a, b) => compareSeq(a?.sequence, b?.sequence));
  return items;
}

export async function fetchResultText(page, { instanceId, session, all = false } = {}) {
  const items = await fetchEntriesBackward(page, {
    instanceId,
    session,
    wantAll: Boolean(all),
    maxPages: all ? 200 : 6,
  });
  return {
    items,
    text: all ? allAssistantText(items) : latestAssistantText(items),
  };
}

// 轮询等待任务进入终态（completed / failed / paused / needs_intervention）。
export async function waitForSessionDone(page, sessionId, { instanceId, timeoutSeconds = 0, intervalMs = 3000 } = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutSeconds) || 0) * 1000;
  for (;;) {
    const session = await fetchSession(page, sessionId, { instanceId });
    if (!timeoutSeconds || Date.now() >= deadline) return session;
    if (['completed', 'failed', 'paused', 'needs_intervention'].includes(session.status)) return session;
    await sleep(Math.min(intervalMs, Math.max(200, deadline - Date.now())));
  }
}

async function waitForComposer(page, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await page.evaluate(`(() => {
      const el = document.querySelector('[data-slate-editor="true"]');
      if (!el) return { exists: false, visible: false, text: '' };
      const rect = el.getBoundingClientRect();
      return {
        exists: true,
        visible: rect.width > 0 && rect.height > 0,
        text: String(el.innerText || '').replace(/\\uFEFF/g, '').trim(),
      };
    })()`);
    if (state && state.exists && state.visible) return state;
    if (Date.now() >= deadline) {
      throw new TeleagentError('等待 TeleAgent 输入框超时：页面上找不到可用的编辑器', { code: 'command_error' });
    }
    await sleep(200);
  }
}

async function waitForRunEnabled(page, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await page.evaluate(`(() => {
      const btn = document.querySelector('button[aria-label="运行"]');
      return { exists: Boolean(btn), disabled: btn ? Boolean(btn.disabled) : true };
    })()`);
    if (state && state.exists && !state.disabled) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

async function confirmPromptDelivered(page, { instanceId, session, prompt, timeoutMs = 20000 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const query = entriesQuery({
        instanceId,
        session,
        limit: ENTRIES_PAGE_LIMIT,
      });
      const res = await apiGet(page, `${UPS_BASE}/entries?${query}`);
      if (res && Array.isArray(res.items) && promptDelivered(res.items, prompt)) return true;
    } catch {
      // 刚创建的会话 UPS 同步可能有延迟，继续轮询。
    }
    if (Date.now() >= deadline) return false;
    await sleep(1000);
  }
}

// 下发提示词：点「新建任务」→ 写入 Slate 编辑器 → 点「运行」→ 轮询新会话并确认提示词已送达。
export async function sendPrompt(page, prompt, { instanceId, timeoutSeconds = 30 } = {}) {
  const message = parsePrompt(prompt);
  await ensureOnApp(page);
  const startedAt = Date.now();
  const timeoutMs = Math.max(5, Number(timeoutSeconds) || 30) * 1000;

  const beforeSessions = await fetchSessions(page, {
    instanceId,
    includeSubagents: true,
    includeArchived: true,
  });

  const clickedNew = await page.evaluate(`(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const target = buttons.find((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && String(b.innerText || '').trim() === '新建任务';
    });
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!clickedNew) {
    throw new TeleagentError('页面上找不到「新建任务」按钮，请确认 TeleAgent 页面已正常加载', { code: 'command_error' });
  }

  await sleep(500);
  await waitForComposer(page);
  const filled = await page.fillText('[data-slate-editor="true"]', message);
  if (!filled || filled.filled === false || filled.verified === false) {
    throw new TeleagentError('提示词未能写入 TeleAgent 输入框', { code: 'command_error' });
  }
  const enabled = await waitForRunEnabled(page, 5000);
  if (!enabled) {
    throw new TeleagentError('「运行」按钮未启用：提示词可能未正确写入输入框', { code: 'command_error' });
  }

  const clickedRun = await page.evaluate(`(() => {
    const btn = document.querySelector('button[aria-label="运行"]');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  if (!clickedRun) {
    throw new TeleagentError('点击「运行」失败：按钮不可用', { code: 'command_error' });
  }

  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    let afterSessions;
    try {
      afterSessions = await fetchSessions(page, {
        instanceId,
        includeSubagents: true,
        includeArchived: true,
      });
    } catch {
      continue;
    }
    const fresh = pickNewSession(beforeSessions, afterSessions, startedAt);
    if (!fresh) continue;
    const remaining = Math.max(1000, Math.min(15000, deadline - Date.now()));
    const delivered = await confirmPromptDelivered(page, {
      instanceId,
      session: fresh,
      prompt: message,
      timeoutMs: remaining,
    });
    return { session: fresh, delivered };
  }

  throw new TeleagentError(
    `提交提示词后 ${Math.round(timeoutMs / 1000)} 秒内没有发现新会话：请检查页面是否弹出错误提示或云端环境是否可用`,
    { code: 'command_error' },
  );
}

export function statusRow(session) {
  return {
    id: session.id,
    status: session.status,
    state: session.state,
    finish: session.finish,
    title: session.title,
    workspace: session.workspaceName,
    path: session.path,
    checkpoint: session.checkpoint,
    parentId: session.parentId,
    archived: session.archived,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export function resultRow(session, textValue) {
  return {
    sessionId: session.id,
    status: session.status,
    title: session.title,
    updatedAt: session.updatedAt,
    text: textValue,
  };
}

export function listRow(session) {
  return {
    id: session.id,
    status: session.status,
    title: session.title,
    parentId: session.parentId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}
