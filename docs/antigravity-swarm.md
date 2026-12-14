# Antigravity Swarm：任务完成与待命

- Google 的[官方 Swarm 文档](https://antigravity.google/docs/swarm/)说明，`/swarm <task>` 把当前对话变成协调者。完成后协调者汇报结果；等待中的成员不消耗 token，无需停止，可以通过提及唤醒，也可以要求协调者永久移除成员。
- [官方 CLI 命令表](https://antigravity.google/docs/cli/reference/)列出 `/swarm <task>` 和 `/swarm board`，未列出 `/swarm stop`。文档也没有把所有后续消息的路由或跨进程恢复定义为 CLI 保证。
- 本插件采用任务完成后保留团队的行为：`finish` 只发布结果，后续普通消息仍交给同一协调者；`/swarm stop` 是本插件显式退出的命令。
