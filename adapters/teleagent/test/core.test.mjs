// 纯逻辑单测（不出网、不依赖 opencli）：状态映射、entries 解析、结果提取、新会话判定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveStatus,
  mapSession,
  resolveSession,
  parseEntries,
  extractAssistantTexts,
  latestAssistantText,
  allAssistantText,
  entriesQuery,
  sessionsQuery,
  latestEntriesCursor,
  nextCursor,
  pickNewSession,
  promptDelivered,
  isLoginUrl,
  isAppUrl,
  sortSessionsNewestFirst,
} from '../core.js';

const entry = (sequence, payload, extra = {}) => ({
  sequence: String(sequence),
  anchor: `anchor-${sequence}`,
  payload: JSON.stringify(payload),
  restricted: false,
  ...extra,
});

test('deriveStatus：state 优先，其次 finish，最后 unknown', () => {
  assert.equal(deriveStatus({ state: 'completed' }), 'completed');
  assert.equal(deriveStatus({ state: 'failed' }), 'failed');
  assert.equal(deriveStatus({ state: 'running' }), 'running');
  assert.equal(deriveStatus({ state: 'CANCELLING' }), 'running');
  assert.equal(deriveStatus({ state: 'idle' }), 'completed');
  assert.equal(deriveStatus({ finish: 'stop' }), 'completed');
  assert.equal(deriveStatus({ finish: 'tool-calls' }), 'completed');
  assert.equal(deriveStatus({ finish: 'weird' }), 'weird');
  assert.equal(deriveStatus({}), 'unknown');
});

test('mapSession：字段映射与时间格式化', () => {
  const s = mapSession({
    resource_id: 'ses_abc',
    title: '演示任务',
    history_id: 'h1',
    state: 'completed',
    finish: 'stop',
    parent_id: '',
    workspace_name: 'TeleAgent的工作空间',
    path: 'D:\\Data\\TeleAgent的工作空间',
    checkpoint: '6',
    created_at: 1797583361755,
    updated_at: 1797583366568,
    archived: false,
    pinned: false,
  });
  assert.equal(s.id, 'ses_abc');
  assert.equal(s.status, 'completed');
  assert.equal(s.historyId, 'h1');
  assert.equal(s.workspaceName, 'TeleAgent的工作空间');
  assert.equal(s.createdAt, '2026-12-18T08:42:41.755Z');
  assert.equal(s.updatedAt, '2026-12-18T08:42:46.568Z');
  assert.equal(s.createdMs, 1797583361755);
  assert.equal(mapSession({}), null);
});

test('resolveSession：精确、唯一前缀、歧义与未找到', () => {
  const sessions = [
    { id: 'ses_a1' },
    { id: 'ses_a2' },
    { id: 'ses_b1' },
  ];
  assert.equal(resolveSession(sessions, 'ses_b1').id, 'ses_b1');
  assert.equal(resolveSession(sessions, 'ses_b').id, 'ses_b1');
  assert.throws(() => resolveSession(sessions, 'ses_a'), /命中 2 条/);
  assert.equal(resolveSession(sessions, 'ses_a1').id, 'ses_a1');
  assert.throws(() => resolveSession(sessions, 'nope'), (err) => err.code === 'not_found');
  assert.throws(() => resolveSession(sessions, ''), (err) => err.code === 'argument_error');
});

test('parseEntries：按 sequence 数值排序，跳过 restricted 与坏 payload', () => {
  const items = [
    entry(10, { type: 'part', kind: 'text', message_id: 'm1', text: 'b' }),
    entry(2, { type: 'part', kind: 'text', message_id: 'm1', text: 'a' }),
    entry(3, { type: 'part', kind: 'text', message_id: 'm2', text: 'x' }, { restricted: true }),
    { sequence: '4', payload: '{not-json' },
  ];
  const parsed = parseEntries(items);
  assert.deepEqual(parsed.map((e) => e.sequence), ['2', '10']);
  assert.equal(parsed[0].payload.text, 'a');
});

test('extractAssistantTexts：角色归属、文本拼接、最后一条助手文本', () => {
  const items = [
    entry(1, { type: 'message', message_id: 'u1', role: 'user' }),
    entry(2, { type: 'part', message_id: 'u1', part_id: 'p1', kind: 'text', text: '请只回复一行：teleagent-ok' }),
    entry(3, { type: 'message', message_id: 'a1', role: 'assistant' }),
    entry(4, { type: 'part', message_id: 'a1', part_id: 'p2', kind: 'reasoning', text: '思考' }),
    entry(5, { type: 'part', message_id: 'a1', part_id: 'p3', kind: 'text', text: 'teleagent-ok' }),
    entry(6, { type: 'message', message_id: 'u2', role: 'user' }),
    entry(7, { type: 'part', message_id: 'u2', part_id: 'p4', kind: 'text', text: '再来一次' }),
    entry(8, { type: 'message', message_id: 'a2', role: 'assistant' }),
    entry(9, { type: 'part', message_id: 'a2', part_id: 'p5', kind: 'text', text: '第一段' }),
    entry(10, { type: 'part', message_id: 'a2', part_id: 'p6', kind: 'text', text: '第二段' }),
  ];
  const texts = extractAssistantTexts(items);
  assert.deepEqual(texts.map((t) => [t.messageId, t.role, t.text]), [
    ['u1', 'user', '请只回复一行：teleagent-ok'],
    ['a1', 'assistant', 'teleagent-ok'],
    ['u2', 'user', '再来一次'],
    ['a2', 'assistant', '第一段第二段'],
  ]);
  assert.equal(latestAssistantText(items), '第一段第二段');
  assert.equal(allAssistantText(items), 'teleagent-ok\n\n---\n\n第一段第二段');
});

test('extractAssistantTexts：同一 part 的重复条目只留最后一条', () => {
  const items = [
    entry(1, { type: 'message', message_id: 'a1', role: 'assistant' }),
    entry(2, { type: 'part', message_id: 'a1', part_id: 'p1', kind: 'text', text: '旧' }),
    entry(3, { type: 'part', message_id: 'a1', part_id: 'p1', kind: 'text', text: '新' }),
  ];
  assert.equal(latestAssistantText(items), '新');
});

test('entriesQuery / sessionsQuery / latestEntriesCursor', () => {
  const eq = entriesQuery({
    instanceId: 'inst-1',
    session: { id: 'ses_1', historyId: 'his_1' },
    before: '3533',
    limit: 64,
  });
  assert.equal(
    eq,
    'instance_id=inst-1&resource_id=ses_1&history_id=his_1&limit=64&before=3533',
  );
  assert.ok(!eq.includes('after='));
  const sq = sessionsQuery({ instanceId: 'inst-1', after: 'MTIz', limit: 64 });
  assert.equal(sq, 'instance_id=inst-1&scope=all&limit=64&after=MTIz');
  assert.equal(latestEntriesCursor({ checkpoint: '3532' }), '3533');
  assert.equal(latestEntriesCursor({ checkpoint: '' }), '');
});

test('nextCursor：has_more=false 返回 null，游标不前进返回 null', () => {
  assert.equal(nextCursor({ has_more: false, next_cursor: '5' }, 'after', '1'), null);
  assert.equal(nextCursor({ has_more: true, next_cursor: '5' }, 'after', '5'), null);
  assert.equal(nextCursor({ has_more: true, next_cursor: '6' }, 'after', '5'), '6');
  assert.equal(nextCursor({ has_more: true, next_cursor: '4' }, 'before', '5'), '4');
  assert.equal(nextCursor({ has_more: true, next_cursor: '5' }, 'before', '5'), null);
  assert.equal(nextCursor({ has_more: true, next_cursor: '6' }, 'before', '5'), null);
  assert.equal(nextCursor({ has_more: true }, 'after', ''), null);
});

test('pickNewSession：只挑新出现、非子智能体、时间不早于起始的会话', () => {
  const before = [{ id: 'ses_old', parentId: '', createdMs: 1000 }];
  const after = [
    { id: 'ses_old', parentId: '', createdMs: 1000, updatedMs: 2000 },
    { id: 'ses_sub', parentId: 'ses_old', createdMs: 5000, updatedMs: 5000 },
    { id: 'ses_old2', parentId: '', createdMs: 100, updatedMs: 100 },
    { id: 'ses_new', parentId: '', createdMs: 9000, updatedMs: 9001 },
  ];
  assert.equal(pickNewSession(before, after, 8000).id, 'ses_new');
  assert.equal(pickNewSession(before, after, 20000), null);
});

test('promptDelivered：命中用户文本 part 前缀', () => {
  const items = [
    entry(1, { type: 'message', message_id: 'u1', role: 'user' }),
    entry(2, { type: 'part', message_id: 'u1', kind: 'text', text: '请只回复一行：teleagent-ok' }),
  ];
  assert.equal(promptDelivered(items, '请只回复一行：teleagent-ok'), true);
  assert.equal(promptDelivered(items, '别的提示词'), false);
  assert.equal(promptDelivered([], 'x'), false);
});

test('URL 判定与排序', () => {
  assert.equal(isLoginUrl('https://agent.teleai.com.cn/meter/teleagent-login/login'), true);
  assert.equal(isAppUrl('https://agent.teleai.com.cn/teleagent'), true);
  assert.equal(isAppUrl('https://agent.teleai.com.cn/teleagent?x=1'), true);
  assert.equal(isAppUrl('https://agent.teleai.com.cn/meter/teleagent-login/login'), false);
  assert.equal(isAppUrl('not a url'), false);
  const sorted = sortSessionsNewestFirst([
    { id: 'a', updatedMs: 100, createdMs: 1 },
    { id: 'b', updatedMs: 300, createdMs: 2 },
    { id: 'c', updatedMs: 200, createdMs: 3 },
  ]);
  assert.deepEqual(sorted.map((s) => s.id), ['b', 'c', 'a']);
});
