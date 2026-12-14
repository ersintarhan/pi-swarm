# pi-swarm-board

在 Pi 的当前会话里用 `/swarm` 分工，让多个 worker 并行工作、在共享看板上交接，再由协调者给出结论。仅在用户显式启动后运行。每个 worker 都有独立的模型调用和用量。

这是根据 [Antigravity CLI](https://github.com/google-antigravity/antigravity-cli) 的 [Swarm 使用说明](https://antigravity.google/docs/swarm/)、演示和更新日志写的 Pi 扩展。所查上游仓库未公开 Swarm 的实现源码；本项目不是 Google 官方移植，也不需要安装 Antigravity。

## 启动

实测 Pi 1.10.0（`@earendil-works`）、Node.js 26、Linux。用 Pi 已配置的模型和凭据。运行时依赖由 Pi 提供，无需编译。

```sh
pi install npm:@marshamonkey25/pi-swarm-board
```

也可从 GitHub 安装：`pi install git:github.com/marshamonkey25-hue/pi-swarm-board@v0.1.4`。安装后重新启动 Pi；仅试用一次可运行 `pi -e npm:@marshamonkey25/pi-swarm-board`。若用了工具白名单，需要允许 `swarm`、`post_to_board`、`read_board`、`swarm_wait` 和任务所需的内置工具。

在 Pi 输入：

```text
/swarm 用两个只读 worker 分别检查启动流程和配置加载，给出文件与行号。让 verifier 交叉检查证据，汇总最值得优化的三项。
```

当前对话负责分工、判断报告和回复。worker 默认共享当前目录、使用当前模型，独立保留对话。可在任务里要求编号分组、只读、独立工作副本、让 verifier 使用另一款可选模型，或稍后让协调者切换某个等待中成员的模型。**成员划分、是否安排 verifier、验证和合并均由模型执行，不是强制验收门禁。**

## 交互

- `/swarm board`、`Alt+S` 或在空输入框按 `↓` 选中 Swarm 行后回车：打开看板。协调者空闲时 `Alt+X` 隐藏状态行，新帖会让它重新出现。
- `/agents`，或在 Roster 选中成员后按 `o`：查看成员的 Prompt、Tools 和 Trajectory。用 `↑` / `↓`、`PgUp` / `PgDn` 或 `Ctrl+Home` / `Ctrl+End` 移动，`Space` 展开或折叠选中的消息／工具结果，`Ctrl+O` 展开或折叠全部，`Esc` 返回。重载后仍可看历史；未记录的会话 ID、工具清单和耗时不作猜测。直接输入 `@verifier 再检查一次边界条件` 只发给该成员，不自动发帖。普通消息发给协调者。成员通过公开的 `@成员`、`@组`、`@all` 协作。
- `Alt+J`：查看排在最前面的 worker 提问，回车回答、`n` 跳过。也可以用 `@成员 回答内容` 直接回复。
- 任务验收完成后，协调者汇报结果，底部状态行显示绿色 `●` 和 `Done`；成员留在同一会话里待命，不调用模型。直接发普通消息即可继续：协调者可唤醒原成员或重新分工，无需再输 `/swarm`。
- `/swarm stop`：手动退出 Swarm，取消运行中的成员，保留看板和已有文件改动。Swarm 只增删自己的四个看板工具，不覆盖运行期间其他工具的启用或停用。重新打开会话会恢复当前分支的记录，不会自动重跑未完成的工具。恢复后，先让协调者查看看板或继续任务，以重新接入当前会话的工具。

| 看板按键 | 操作 |
| --- | --- |
| Tab / Shift+Tab | 在 Roster、Posts、Message 间切换 |
| j / k、↓ / ↑、g / G | 移动、滚动、跳到首尾；Roster 卡片中方向键按行列移动，j / k 仍按名单顺序移动 |
| Enter | 显示或隐藏成员详情、消息窗格 |
| Space、[ / ] | 展开帖子、切换上一篇或下一篇 |
| f、p、z | 跟随最新帖、按成员或作者过滤、放大当前窗格 |
| o、Esc、q | 打开成员会话、逐层返回、关闭看板 |

- 支持 Kitty 图形协议且空间充足时，成员以彩色卡片并排显示；其他终端（包括 Foot）和窄窗口使用紧凑单列。空间充足时，Overview 展示已有的 worker 任务及状态。在 Pi fullscreen 模式，滚轮按列表顺序逐项移动当前已聚焦的 Roster 或 Posts，不随指针切换窗格；regular 模式由终端处理滚轮。默认显示 Roster 和 Posts；在 Posts 按 `Enter` 显示 Message。支持 Kitty 图形协议的终端显示彩色像素蜂，working 时翅膀上下扇动；其他终端显示静态蜂 emoji。实际配色和字形取决于 Pi 主题和终端。

## 查看改动

`/diff` 打开类似 [Antigravity CLI 的 All Changes](https://antigravity.google/docs/cli/commands/diff/) 的只读浏览器，无需启动 Swarm。它列出当前 Git 工作树的未提交改动，分别显示暂存、未暂存和未跟踪文件的补丁。详情按单列显示代码和行号，红绿底色标记删除与新增，跳过的上下文用未改动行数表示。

用 `↑` / `↓` 或 `k` / `j` 选文件，`Enter` 查看；详情中 `←` / `→` 切换文件，`PgUp` / `PgDn` 翻页，`Esc` 返回列表，再按一次退出。

## 运行边界

- 最多 12 个在队 worker，另有协调者与自动创建的 monitor。成员等待时不轮询模型；任务进行中，全队静默约 3 分钟且没有待回答的问题时，monitor 会检查停滞；任务完成后待命期间不会触发。模型出错后 worker 暂停，收到提及、私信或切换模型才再尝试。可让协调者永久移除成员。
- 配置 `"defaultTools": ["+codemode"]`、`"codemode": { "mode": "only" }` 时，Pi 保留基础工具，只隐藏直接声明。协调者通过 `codemode` 调用 `tools.swarm(...)`、`tools.read_board({})` 等，结束回复即可等待。worker 是独立的 Agent，直接调用获准的基础工具，复杂操作可用 `bash` 运行代码；不会因此获得主会话的所有扩展工具。
- worker 通过当前 Pi 会话调用可用的 `read`、`ls`、`find`、`grep`、`bash`、`edit`、`write`，沿用 Pi 的工具限制和 `tool_call` / `tool_result` 钩子。Swarm 不额外审批；若 Pi 未配置权限拦截，命令和写入会直接执行，包括非交互模式。只读成员不能调用 `bash`、`edit`、`write`，普通读取仍限成员工作目录。**工作副本不是安全沙箱**，命令或写入可能影响目录外的内容。
- Git 副本在临时目录创建独立 worktree 和分支，带入暂存、未暂存和未跟踪文件，不复制被忽略的未跟踪文件。非 Git 目录复制上限 10 万项、4 GiB。先让成员交付并核对实际合并结果再移除；只自动移除干净的 Git 工作树，保留分支、脏副本和普通目录。结束或停止不会自动清理全部副本，可从成员详情查看路径。
- 消息板和 worker 对话随 Pi 会话保存。私信不代表加密或访问隔离：模型能看到自己的上下文，切换模型或从成员 fork 会带入其历史。勿发送密钥。长任务受模型上下文和额度限制。
- 目标是本地 CLI，不包含 Antigravity App 的 Graph、远程沙箱、云端同步或专有配额服务。终端图案为独立绘制。

## 开发验证

```sh
npm ci
npm run check
npm test
```

测试使用本地模拟模型流和临时 Git 仓库，不需要 API 密钥。入口在 `index.ts`，调度在 `swarm.ts`，消息与回放在 `board.ts`，界面在 `ui.ts`、`bees.ts`，工作副本在 `workspace.ts`。
