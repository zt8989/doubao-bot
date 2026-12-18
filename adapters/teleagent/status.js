// 查询单个 TeleAgent 会话的状态与基本信息。
import { cli, Strategy } from '@jackwener/opencli/registry';
import { browserCommand, ensureOnApp, fetchSession, resolveInstanceId, statusRow } from './rest.js';

cli({
  site: 'teleagent',
  name: 'status',
  description: '查看 TeleAgent 会话状态（id 可写唯一前缀）',
  access: 'read',
  domain: 'agent.teleai.com.cn',
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'session', type: 'string', required: true, positional: true, help: '会话 id（resource_id，可唯一前缀）' },
    { name: 'instance', type: 'string', default: '', help: '云端实例 id（默认自动发现）' },
  ],
  columns: ['id', 'status', 'state', 'finish', 'title', 'workspace', 'path', 'checkpoint', 'createdAt', 'updatedAt'],
  func: browserCommand('status', async (page, args) => {
    await ensureOnApp(page);
    const instanceId = await resolveInstanceId(page, args.instance);
    const session = await fetchSession(page, args.session, { instanceId });
    return [statusRow(session)];
  }),
});
