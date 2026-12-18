---
name: gitea
description: 通过 REST API 操作内网 Gitea（http://106.54.199.229:3000，仓库 yyzl/win-ai-harness）。当用户给出该域名下的任意链接（/pulls/N、/issues/N、/src/…、仓库首页）、或提到 win-ai-harness 的工单/PR 编号、或要求建单、看单、评论、打标签、指派、合并/关闭 PR 时使用。看到 106.54.199.229:3000 的链接即直接执行对应命令，不要反问用户，也不要用 web_fetch 抓页面（私有库匿名访问会返回 404）。它只负责读写，接单编排见 foreman。
---

# Gitea（内网 106.54.199.229:3000）

用 REST API，令牌放在 `~/.foreman/gitea-token`。统一走包装脚本 `scripts/gitea.mjs`
（Node 版全平台可用，自动解软链、透传 JSON）：

```bash
node "$SKILL_DIR/scripts/gitea.mjs" pr-view 217 --repo yyzl/win-ai-harness
```

命令实现在仓库 `gitea/` 包（CLI 入口 `gitea/bin/gitea.mjs`），foreman 直接复用同一份
`gitea/src/api.mjs`。单次调用是秒级，不用后台跑、不用等 20–40s。

## OpenCLI gitea 补充（只列 REST 做不到的）

`opencli gitea` 适配器已从 git 恢复，与上面的 CLI 同名同参、同一份实现。只在两种情况走它：

- **令牌不可用/失效**：`opencli gitea <同名命令>` 复用 Chrome 登录态，当备用通道。
- **要取 REST 没有的字段**：关闭操作人、合并操作人、仓库 activity 动态（REST 实体没有
  `closer`、`merged_by`、`activity`），只能 `opencli browser open <页面>` 后 `opencli browser eval` 取数。

其余读写在 `gitea` CLI 跑就行，不要两边重复执行。

## 令牌

优先级：`GITEA_TOKEN` → `GITEA_TOKEN_FILE` → `~/.foreman/gitea-token` → `~/.config/gitea/token`。
站点地址：`GITEA_BASE_URL` → `~/.foreman/config.json` 的 `gitea.baseUrl` → 默认内网地址。

生成：Gitea「设置 → 应用 → 管理 Access Token」，至少勾 issue / repository / organization 的读写，
令牌只显示一次，写入文件后 `chmod 600`。令牌失效时接口返回 `auth_required`，重新生成即可，不要反复重试。

## URL → 命令路由

| 用户给的东西 | 动作 |
|---|---|
| `…/pulls/N` | `pr-view N --repo <owner/name>`；问「为什么不能合并」先读 `mergeNote` |
| `…/issues/N` | `issue-view N --repo <owner/name>` |
| `…/pulls` / `…/issues`（列表页） | `search "" --repo <owner/name> --state open` 或 `explore pulls` |
| `…/src/branch/<name>`、commit 链接 | 归 git：`git log` / `git diff`，不走 gitea |
| 只给编号、没给仓库 | 取 foreman 配置 `repos[]` 里的仓库；不确定就问 |

`<owner/name>` 取 URL 路径第 1、2 段。**`--repo` 必填**，漏了直接报错。

## 命令速查

```bash
# 读
pr-view <pr> --repo R [--files]  # 状态/正文/mergeNote/改动文件
pull-list --repo R --state open  # 列仓库 PR（带回 author、base、head）
issue-view <issue> --repo R
search "关键词" --repo R --state open --label <id>
label-list --repo R              # 仓库级 + 组织级标签；查名→id
milestone "" --repo R
explore issues|pulls|milestones|repos

# 写（授权边界见下文「写操作授权边界」节）
issue --repo R --title "标题" --body "md" --label needs-triage
issue-comment <n> "md" --repo R
issue-edit <n> --repo R --title/--body/--append/--label-add/--label-remove/--set-labels
close <n> --repo R ; reopen <n> --repo R        # 工单与 PR 共用编号，对 PR 一样有效
pr --repo R --base <目标> --head <源> --title "标题" --body "md" [--draft]
pr-merge <pr> --repo R [--style merge|rebase|squash] [--delete-branch]
assign <n> <user> --repo R ; due <n> <date> --repo R ; milestone-set <n> <ms> --repo R
branch <issue> [name] --repo R [--base B]   # 显式 name 原样建分支；缺省 issue-{n}-{slug}（保护规则绕行见 gitea --help）
```

完整参数表（23 条命令）见 `references/commands.md`。

## 判断「没什么可合并」

`pr-view` 的 `mergeNote` 会直说（例：*此分支已经包含在目标分支中，没有什么可以合并*）。
再用本地 git 交叉验证，别只看网页：

```bash
git merge-base --is-ancestor <head-sha> <base-branch> && echo "已包含 → 重复单"
git log --oneline <base>..<head>   # 空 = 0 提交
```

典型成因：**同一分支开了两次 PR**，先合的把提交带进目标分支，后开的自然无可合并。
处置：关闭重复单 + 评论写「重复于 #X，分支已由 #X 合入 <base>」。

## 写操作

gitea 的写命令全部直接调本技能 REST 能力，建 PR / 合并 PR 也不例外：

```bash
pr --repo R --base <基线> --head <分支> --title "…" --body "…" [--draft]   # 建 PR
pr-merge <N> --repo R [--style merge|rebase|squash] [--delete-branch]      # 合并
```

- 建 PR 前先 `pull-list` 查同分支是否已有 PR；合并前先看 `pr-view` 的 `mergeNote`，判法见上文「判断『没什么可合并』」节。
- 对已是目标状态的 PR 重复合并会返回 `empty_result`，不是故障（见「执行注意」）。

其余写——建单 `issue`、评论 `issue-comment`、改 `issue-edit`、`close`/`reopen`、`assign`/`due`/`milestone-set`——同样直接调。

## 写操作授权边界（路由智能体必读）

gitea 写操作「用户明确要求才执行」的口径，按调用者身份分两档：

- **路由/编排智能体（foreman 授予接单与决策编排权的 agent）**：在**接单/决策单流程内**的写操作——建单（拆单/补单）、改标签（triage 分流）、评论（进度/结论留痕）、指派、关单——视为**已获授权，直接执行**，无需逐次向用户确认；这就是编排权的一部分。流程内拿不准的只有两类：合并保护分支的 PR（必须人工批准 + CI 通过）、以及流程外的新动作。
- **流程外**：与当前接单/决策流程无关的写操作（随手改无关工单、批量改历史单、发非流程内的公告性内容），仍需用户明确要求才执行。
- **人类会话直接调用**：维持原口径——用户明确要求才执行写操作。

## 执行注意

- **错误口径**：输出 `{ok:false,error:{code,message,status?}}`。`auth_required` 重生成令牌；
  `not_found` 看编号/仓库；`empty_result` 表示“已经是目标状态/无需重复操作”，不是故障。
- **标签 id vs 名字**：`search --label` 收 id（内部翻成名字再按 id 精确过滤）；`issue --label` /
  `issue-edit --label-add` 收名字或 id。组织级标签（`needs-triage` 等）会被 `label-list` 合并返回。
- **里程碑名可能全是数字**（`1105`、`1126`）：先按 id、再按名字匹配。
- **列表不带正文**：`search` / `pull-list` 只回收敛字段；正文用 `issue-view` / `pr-view`。
- **web_fetch 必 404**：私有库匿名访问一律 not found，不能用它判断链接是否失效。

## 本仓约定（yyzl/win-ai-harness）

- 标题/正文中文；长设计放 `docs/`，工单只放链接与上下文。
- triage 标签：`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`。
  `ready-for-agent` 只是「可以交给执行器」的标记，不代表已经有东西会自动接手；接单编排在 `foreman` 里。
- PR 正文按仓库模板：Summary、提交与范围、自证（测试结果）、Merge Danger、验收判据。
- 细则见仓库 `docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`。

## 已知案例（2026-11-10）

PR #217（`fix/issue-210-env-secrets` → `sit-20261126`）显示无可合并：同分支的 #215 已合入 sit
（合并提交 `23e7cac`），head `66bef76` 已是基线祖先 → 关闭 #217 并留评论；前端「从 win-manager
导入」改动在本地分支 `feat/issue-210-mcp-import`（未推送），另行开单。
