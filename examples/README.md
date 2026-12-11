# examples —— 岗位提示词与定时任务的典型样例

## prompts/（岗位提示词）

- **岗位提示词（agents/*.md）的主本已全部外置**到 `~/.foreman/agents/<名称>.md`，内置不再保留。
  新机器/新岗位：把这里的样例复制到 `~/.foreman/agents/<名称>.md` 即生效（每次调用现读，服务免重启）。
- `~/.foreman/agents/` 即岗位、无白名单：放 `<名称>.md` 就是 `<名称>` 岗，`foreman session open --role <名称>` 直用。
- lane 提示词（orchestrator/dispatch/router/merge）仍是引擎内置（src/builtin/*.md），这里放副本仅供参考。

## schedules/（定时任务）

- 定时任务放 `~/.foreman/schedules/<名称>.json`，一文件一任务，文件覆盖内置同名与 cron/enabled。
- 两类典型：
  - **脚本类**（executor: script，跑内部函数）：apiWatch / router / mergeWatch / prWatch / pickup
  - **agent 类**（executor: agent，按 prompt 开/续 agent 会话）：review-triage
- `enabled: false` 的样例（mail、daily-stats、pr-comment-merge）没有收录；要参照格式看本目录即可。
