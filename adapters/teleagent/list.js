// 列出 TeleAgent（云端 Windows 智能体）的会话与执行状态。
// 数据走页面上下文的 UPS REST 接口，复用 Chrome 登录态。
import { cli, Strategy } from '@jackwener/opencli/registry';
import { browserCommand, ensureOnApp, fetchSessions, listRow, resolveInstanceId } from './rest.js';

cli({
  site: 'teleagent',
  name: 'list',
  description: '列出 TeleAgent 会话与执行状态（Chrome 登录态）',
  access: 'read',
  domain: 'agent.teleai.com.cn',
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'limit', type: 'int', default: 20, help: '最多返回条数，0 表示全部' },
    { name: 'all', type: 'bool', default: false, help: '包含子智能体会话（parent_id 非空）' },
    { name: 'archived', type: 'bool', default: false, help: '包含已归档会话' },
    { name: 'instance', type: 'string', default: '', help: '云端实例 id（默认自动发现）' },
  ],
  columns: ['id', 'status', 'title', 'parentId', 'createdAt', 'updatedAt'],
  func: browserCommand('list', async (page, args) => {
    await ensureOnApp(page);
    const instanceId = await resolveInstanceId(page, args.instance);
    const rawLimit = Number(args.limit ?? 20);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
    const sessions = await fetchSessions(page, {
      instanceId,
      limit,
      includeSubagents: Boolean(args.all),
      includeArchived: Boolean(args.archived),
    });
    return sessions.map(listRow);
  }),
});
