// 下发提示词/任务：在 TeleAgent 页面新建任务并提交，返回新会话 id。
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError } from '@jackwener/opencli/errors';
import { browserCommand, ensureOnApp, resolveInstanceId, sendPrompt } from './rest.js';

cli({
  site: 'teleagent',
  name: 'send',
  description: '下发提示词/任务到 TeleAgent 云端 Windows 智能体（新建任务）',
  access: 'write',
  domain: 'agent.teleai.com.cn',
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'prompt', type: 'string', required: true, positional: true, help: '提示词/任务内容' },
    { name: 'timeout', type: 'int', default: 30, help: '等待新会话出现的秒数' },
    { name: 'instance', type: 'string', default: '', help: '云端实例 id（默认自动发现）' },
  ],
  columns: ['sessionId', 'status', 'title', 'createdAt', 'promptDelivered'],
  func: browserCommand('send', async (page, args) => {
    const timeout = Number(args.timeout ?? 30);
    if (!Number.isInteger(timeout) || timeout <= 0) {
      throw new ArgumentError('--timeout 必须是正整数（秒）');
    }
    await ensureOnApp(page);
    const instanceId = await resolveInstanceId(page, args.instance);
    const { session, delivered } = await sendPrompt(page, args.prompt, {
      instanceId,
      timeoutSeconds: timeout,
    });
    return [
      {
        sessionId: session.id,
        status: session.status,
        title: session.title,
        createdAt: session.createdAt,
        promptDelivered: delivered,
      },
    ];
  }),
});
