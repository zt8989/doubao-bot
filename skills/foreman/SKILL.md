---
name: foreman
description: 会话编排 CLI（doubao-bot/foreman）：开独立工作会话、续说/归档会话、登记监听与收工回投、统一外发（邮件/飞书/微信）与常驻服务管理。用户提到 foreman、开工作会话、派编码/审查/调研会话、steer 续说、归档会话、inbox/outbox、常驻服务时使用。
---

# foreman：会话编排与常驻服务

工单 / PR（Gitea）集成已整块移除：`hand` / `route` / `clean` / `ws` / `pr` / `issue` / `mail` / `run` / `pickup` / `retry` 等命令不再存在。task 账本与 `tasks` 会话树视图也已移除。foreman 现在只管会话、外发与常驻服务。

## 常用命令

```bash
# 服务
foreman serve [--daemon]        # 起常驻服务（HTTP 单通道：CLI RPC + 控制台）
foreman stop | ping | status    # 收口 / 探活 / 看状态
foreman service restart [--safe] [--wait]
foreman doctor [--start]        # 体检：dws / herdr / 仓库基线 / 邮件通道
foreman roles                   # 列岗位（~/.foreman/agents/<名称>.md）

# 工作会话
foreman session open [--role coder] --repo <worktree绝对路径> (--prompt "<文本>" | --prompt-file <文件>) [--notify <回投会话>]
foreman session open [--role reviewer] --cwd <目录绝对路径> (--prompt "<文本>" | --prompt-file <文件>)
foreman session history <会话名|sess_会话id> [--max-chars <字数>]
foreman session archive <会话名|convId>
foreman message <会话名|convId> --text "<续说内容>" [--mode steer|queue]  # 默认 steer 插入当前轮；queue 排队到当前轮之后

# 监听
foreman watch add <会话id|标题> [--notify <目标>] | list | rm | poll

# 外发与队列
foreman send --type mail|lark|feishu|wechat ...
foreman outbox list|run ; foreman inbox list ; foreman worker run

# 其它
foreman build run --cmd "<构建/测试命令>" [--cwd <目录>] [--wait-minutes 90]
foreman sessions
```

## 工作流规则

- `session open` 的 `--repo` 必须是存在的 git worktree/仓库；`--cwd` 用现成普通目录（reviewer/researcher/acceptance）。首条消息用 `--prompt <文本>` 或 `--prompt-file <文件>` 二选一（文件必须存在且非空）；`--role` 可选，给了就把 `~/.foreman/agents/<名称>.md` 全文放在首条消息最前，不给则是无名岗位会话（默认会话名 `foreman-session-…`）。
- `role` = `~/.foreman/agents/<岗位名>.md`（外置，运行时可加，无白名单）；`foreman roles` 可列。
- 会话收工结论经 Inbox `task.update` 投给发起方（`--notify` 或环境里的 `HERDR_PANE_ID` 解析；解析不到回落 router）；`steer` 只投已存在的会话。
- 岗位提示词在 `~/.foreman/agents/` 下；验收岗（acceptance）全量测试串行，同一时刻只跑一个。
- 定时任务定义在 `~/.foreman/schedules/<id>.json`；内置只剩 `router`（执行会话轮询）与工作时间窗。
- 合并保护与人工验收等规矩不再由 foreman 管理。
