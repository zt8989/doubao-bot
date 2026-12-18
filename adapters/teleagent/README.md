# teleagent（opencli 适配器）

TeleAgent 星辰超级智能体（云端 Windows 智能体，https://agent.teleai.com.cn/teleagent）的 opencli 适配器。
复用 **Chrome 登录态**（`Strategy.COOKIE` + 页面上下文同源 fetch），不保存、不硬编码任何凭据。

## 命令

```bash
opencli teleagent list [--limit 20] [--all] [--archived] [-f json]
opencli teleagent status <session-id|前缀> [-f json]
opencli teleagent send '<提示词/任务>' [--timeout 30] [-f json]
opencli teleagent result <session-id|前缀> [--wait 60] [--all] [-f json]
```

- `list`：列出会话与状态（默认只列根任务，`--all` 含子智能体会话，`--archived` 含归档）。
- `status`：单个会话状态（`status` = running / completed / failed / paused / needs_intervention）。
- `send`：新建任务并提交提示词，返回新会话 id 与 `promptDelivered`；不等任务跑完。
- `result`：取回文本结果（默认最后一条助手文本；`--all` 拼接全部助手文本段；`--wait <秒>` 等任务到终态）。

`--instance <id>` 可显式指定云端实例；默认从 `/teleagent-manager/v1/instance/list` 自动发现。

## 接口清单（探察结论）

鉴权：Chrome 登录后的 cookie `operationToken` / `x-token`；HTTP 请求带 `X-Token` 头（页面上下文同源 fetch，cookie 自动携带）。

| 用途 | 接口 | 说明 |
| --- | --- | --- |
| 实例发现 | `GET /teleagent-manager/v1/instance/list` | `data[].id` 即云端 Windows 实例 id；只需 cookie（可加 `X-Client-Platform: web`） |
| 会话列表/状态 | `GET /teleagent-ups/task/sessions?instance_id=...&scope=all&limit=64&after=<cursor>` | 返回 `{items, has_more, next_cursor}`；item 含 `resource_id`、`history_id`、`title`、`state`/`finish`、`parent_id`、`created_at`、`updated_at`、`checkpoint` |
| 会话历史 | `GET /teleagent-ups/task/entries?instance_id=...&resource_id=...&history_id=...&limit=64[&before=<seq>][&after=<seq>]` | 单页 limit 上限 64；`after` 从旧到新，`before=checkpoint+1` 取最新一页（倒序） |
| 下发任务 | 页面 UI（`新建任务` → Slate 编辑器 `[data-slate-editor="true"]` → `button[aria-label="运行"]`） | 底层是 WebSocket 中继 `wss://agent.teleai.com.cn/superCowork/sapi/ws` 上的 AIS 原生 RPC（protobuf），首版走页面提交，不发二进制帧 |
| 读取登录信息 | `GET /superCowork/sapi/cowork/user_info`（`X-Token`） | 可用于确认登录态；未登录返回 `{"error":"missing token"}` 或 `code:4001` |

entries 的 `payload` 是 JSON 字符串：
- `type: "message"`：`{message_id, role: "user"|"assistant", extra}`
- `type: "part"`：`{message_id, part_id, kind: "text"|"reasoning"|"tool"|"step-start"|"step-finish"|..., text}`

文本结果 = 按 sequence 排序后，归并 `role=assistant` 消息下 `kind=text` 的 part。

## 发布

```bash
node scripts/publish.mjs adapters    # 拷到 dist/adapters/teleagent 并挂到 ~/.opencli/clis/teleagent
opencli daemon restart
```

## 测试

```bash
node --test adapters/teleagent/test/*.test.mjs
```
