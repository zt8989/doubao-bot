// 取回 TeleAgent 会话的文本结果（最后一条助手文本；--all 返回全部助手文本段）。
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import {
  browserCommand,
  ensureOnApp,
  fetchResultText,
  fetchSession,
  resolveInstanceId,
  resultRow,
  waitForSessionDone,
} from './rest.js';

cli({
  site: 'teleagent',
  name: 'result',
  description: '取回 TeleAgent 会话的文本结果',
  access: 'read',
  domain: 'agent.teleai.com.cn',
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'session', type: 'string', required: true, positional: true, help: '会话 id（resource_id，可唯一前缀）' },
    { name: 'all', type: 'bool', default: false, help: '返回全部助手文本段（按顺序用分隔线拼接）' },
    { name: 'wait', type: 'int', default: 0, help: '等待任务进入终态的最长秒数，0 表示不等待' },
    { name: 'instance', type: 'string', default: '', help: '云端实例 id（默认自动发现）' },
  ],
  columns: ['sessionId', 'status', 'title', 'updatedAt', 'text'],
  func: browserCommand('result', async (page, args) => {
    const waitSeconds = Number(args.wait ?? 0);
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0) {
      throw new ArgumentError('--wait 必须是非负整数（秒）');
    }
    await ensureOnApp(page);
    const instanceId = await resolveInstanceId(page, args.instance);
    const session = waitSeconds > 0
      ? await waitForSessionDone(page, args.session, { instanceId, timeoutSeconds: waitSeconds })
      : await fetchSession(page, args.session, { instanceId });

    const { text } = await fetchResultText(page, { instanceId, session, all: Boolean(args.all) });
    if (!text.trim() && session.status === 'completed') {
      throw new EmptyResultError('teleagent result', `会话 ${session.id} 已完成，但没有助手文本输出`);
    }
    return [resultRow(session, text)];
  }),
});
