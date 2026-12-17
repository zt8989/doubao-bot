# foreman

会话编排 + 常驻服务，`doubao-bot` 工程里的子包（源码就在 `doubao-bot/foreman`，`npm link` 成全局 `foreman`）。

工单 / PR（Gitea）集成已整块移除：foreman 不再读写 Gitea，也不再提供 `hand` / `pr` / `issue` / `ws` / `clean` / `run` / `pickup` / `retry` / `mail` / `route` 等命令。现在只做三件事：

| 做什么 | 怎么用 |
| --- | --- |
| **工作会话** | `session open` 开独立工作会话（yolo 不卡审批），收工结论自动经 Inbox 投回发起方；`session history` / `session archive` / `steer` 续说与收口 |
| **常驻服务** | `serve` / `stop` / `ping` / `status`；HTTP 单通道同时提供 CLI RPC 与控制台页面；`watch` 登记监听，`poll` 立刻跑一轮 |
| **外发与任务** | `send`（邮件 / 飞书 / 微信，经 Outbox 持久投递）、`task` 账本、`inbox` / `outbox`、`worker run`、`build run` 目录级构建互斥锁、`service restart`、`doctor` |

执行载体（配置 `agent`）：`noop` = 不开会话（默认）；`dws` = 豆包桌面端；`zcode` = ZCode CLI（TUI 常驻 herdr 窗格，可围观/插手/批权限）。

`zcode` 会话收工后默认空闲 `zcode.idleExitSeconds`（默认 120 秒，0=关）就退掉 pane 里的 TUI 进程（保内存）；herdr 工作区/pane、账本条目与 zcode 会话库不动，会话历史仍可读，后续 `steer` / `notify` / `send` 来了在原 pane 里 `--resume <sessionId>` 重新拉起 TUI。

## 命令

```
foreman serve [--daemon] [-c <配置>]
foreman stop|ping|status|doctor [-c <配置>]
foreman roles                                   列出岗位（~/.foreman/agents/<名称>.md）
foreman watch add <target> [--notify <target>] | list | rm | poll
foreman session open --role <岗位名> [--task <task名>] --repo <worktree>|--cwd <目录> --task-file <文件>
foreman session history <target> [--max-chars <N>]
foreman session archive <target>
foreman steer <会话名|convId> --text <续说内容>
foreman orch show
foreman report --text <结论> [--file <文档>] [--session <会话>]
foreman task new <名称> --memo "<Goal>" [--agent <会话名>]
foreman task memo|bind|unbind|list|show|close|report …
foreman build run --cmd "<构建/测试命令>" [--cwd <目录>] [--wait-minutes 90] [--session <名>]
foreman send --type mail|lark|feishu|wechat …
foreman outbox list|run | foreman inbox list | foreman worker run
foreman service restart [--safe] [--wait] [--timeout <分钟>]
foreman tasks [--json] | foreman sessions
foreman help
```

## 配置

`~/.foreman/config.json`（或 `-c <路径>` / `FOREMAN_CONFIG_DIR=<目录>`）。常用段：

- `agent`：`noop` | `dws` | `zcode`
- `router`：router agent 会话（`enabled` / `intervalSeconds` / `recreateAfterHours` / `cron`）
- `agentSchedules[]`：自定义 Agent 定时任务（定义面在 `~/.foreman/schedules/<id>.json`）
- `workHours`：工作时间窗
- `feishu` / `wechat`：IM 入站通道与外发
- `service`：`pidFile` / `logFile` / `http.{host,port,db,portFile,tokenFile}` / `handshakeTimeoutMs` / `stopTimeoutMs`
- `inbox` / `outbox`：Worker / Dispatcher 轮询参数
- `products[]` / `repos[]`：项目工程元数据（控制台「项目」面板）
- `mail`：`bin` / `confirmed`（`send --type mail` 用的驱动）

## 状态与控制台

- 状态文件默认 `~/.foreman/state.json`，控制台库 `~/.foreman/console.db`；pid/port/log 默认落在同目录。
- 控制台与 CLI 共用 HTTP 端口（默认 127.0.0.1:7317）；监听非回环地址时需要 `token`（`console.token`）。
- 前端走 Vite 构建产物 `console/dist`；改完 `console/` 源码跑 `npm run build:console`。

## 测试

```bash
npm test          # node --test test/*.test.mjs
```
