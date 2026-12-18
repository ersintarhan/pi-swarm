# pi-swarm-board

[English](https://github.com/marshamonkey25-hue/pi-swarm-board/blob/main/README.md) · 简体中文

在 Pi 的当前会话里让多个 worker 并行工作。主对话负责协调；各 worker 使用独立的模型上下文，并在共享看板汇报。无需离开 Pi，就能查看成员的工具调用和 Git 未提交改动。

![Swarm 看板，显示像素蜂、成员名单、近期帖子和已展开的消息窗格](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/board.png)

灵感来自 [Antigravity CLI 的 Swarm](https://antigravity.google/docs/swarm/)。这是独立开发的 Pi 扩展，不是官方移植，无需安装 Antigravity，也不提供其应用、远程沙箱或云端同步。[在 GitHub 查看截图](https://github.com/marshamonkey25-hue/pi-swarm-board/tree/main/docs/screenshots)。

## 安装与上手

已在 Linux 上用 Pi 1.10.0（`@earendil-works`）和 Node.js 26 验证。扩展沿用 Pi 已配置的模型和凭据，无需编译。

```sh
pi install npm:@marshamonkey25/pi-swarm-board
```

安装后重启 Pi，也可通过 GitHub 安装：`pi install git:github.com/marshamonkey25-hue/pi-swarm-board@v0.1.10`。只想试用已发布的包，可以运行 `pi -e npm:@marshamonkey25/pi-swarm-board`。

**试用源码：** 要试用当前源码，在仓库目录执行 `npm ci` 后运行 `pi -e ./index.ts`，不要同时加载已发布的扩展。

在 Pi 中输入 `/swarm` 和任务，显式启动 Swarm。扩展会为协调者自动加载原创 skill，借鉴 Antigravity 的内置 Swarm 实践：优先安排能解除其他任务依赖的工作、验证合入后的结果，并在任务结束后保持团队待命。各角色的指令仅按需加载，不注册为全局 `/skill:` 命令。[与 Antigravity CLI 的对照说明](https://github.com/marshamonkey25-hue/pi-swarm-board/blob/main/docs/antigravity-swarm.md)。

例如：

```text
/swarm 让两个只读 worker 分别检查启动流程和配置加载，请 verifier 复核，再用文件和行号说明最值得改进的三项。
```

worker 默认使用当前模型、共享当前工作目录，各自发起模型调用并消耗额度。按需要求协调者指定其他可用模型、只读权限或独立工作副本。如何分工、复核和合并由协调者模型决定，复核不是强制审批门槛。

## 使用看板

| 命令或快捷键 | 操作 |
| --- | --- |
| `/swarm board`、`Alt+S` | 打开看板。也可以在空输入框按 `↓` 选中 Swarm 状态行，再按 `Enter`。 |
| `/swarm web` | 打开或复用本机只读看板，显示访问地址。 |
| `/swarm web stop` | 仅关闭网页服务，Swarm 继续运行。 |
| `Alt+X` | 协调者空闲时隐藏状态行；有新帖后重新显示。 |
| `/agents`，或在 Roster 选中成员后按 `o` | 查看该成员的任务、工具清单和执行轨迹。 |
| `@成员 消息` | 向指定成员直接发送消息，不自动发到看板。不带收件人的普通消息发给协调者。 |
| `/swarm stop` | 取消正在运行的 worker 并退出 Swarm；保留看板历史和文件改动。 |

**Message 窗格：** 从 0.1.5 起，每次按 `Alt+S` 打开看板时，Message 默认展开，焦点仍在 Posts。在 Posts 按 `Enter` 可展开或收起 Message；通过 `/swarm board` 或状态行的 `Enter` 打开时仍默认收起。

- **导航：** `Tab` / `Shift+Tab` 切换窗格；`j` / `k` 按列表顺序移动，Roster 网格中的方向键按行列移动；`g` / `G` 跳到首尾。在 Pi fullscreen 模式中，滚轮在当前聚焦的 Roster 或 Posts 逐项移动，不切换焦点；regular 模式由终端处理滚轮。
- **查看：** 在 Roster 按 `Enter` 展开或收起成员详情；在 Posts 按 `Space` 展开帖子。`[` / `]` 切换前后帖子，`f` 切换跟随，`p` 按成员筛选，`z` 放大当前窗格。`Esc` 返回，`q` 关闭看板。
- **显示：** 支持 Kitty 图形协议时显示像素蜂，工作时蜂会扇翅；空间足够时显示 Roster 卡片。其他终端用静态蜂 emoji，窄窗口使用紧凑名单。任务标题、分派说明与看板帖子会跟随用户的语言，界面标签保持英文。

成员可以在看板上用公开的 `@成员`、`@组` 或 `@all` 唤醒其他成员。需要决策时，worker 在看板上向 `@coordinator` 报告阻塞并等待，由协调者在必要时向用户确认。协调者标记任务完成后，状态行显示 **Done**，团队待命而不轮询模型。发送后续消息可继续使用原团队。重新打开已保存的 Pi 会话会恢复当前分支的历史，不会重跑中断的工具。

## 在 Overview 查看进度

打开 `/swarm board`，看板宽度至少 54 列且有足够空间时显示概览。Pi 根据公开分工和帖子展示进度和阻塞，空间允许时还会显示摘要和近期截图说明。`swarm_pane` 指导协调者按交付目标给任务分组，不新增 agent。没有分组计划时，看板逐项列出任务。

- **默认监测：** 分派首名 worker 时，Pi 自动添加 `monitor`。若任务未完成、全队空闲且约三分钟无进展，Pi 可唤醒它检查停滞并提醒 `@coordinator`。等待时不轮询模型，唤醒检查会消耗模型额度。
- **按需解说：** 请明确提出，例如 `/swarm 检查启动流程，并添加 narrator 概括进展。` 需要协调者按名称添加 `narrator`，Pi 不解析用户文字来启用它。这个额外的 agent 会因公开更新而消耗模型额度，默认只能读取公开看板和概览、发布简短摘要及等待，不能发帖、操作文件或批准任务完成。两个观察角色均不计入任务进度。

**本地文件。** 使用持久化会话时，可让协调者通过 `swarm` 的 `status` 操作查询概览目录。Pi 在会话文件所在目录的 `swarm/<session-id>/<swarm-id>/` 下导出 `plan.json` 和 `view.json`。快照可包含公开文本和绝对路径，不包含私聊记录。纯内存会话不导出文件，也没有截图目录。

**截图。** 对于界面改动，有权保存图片的 worker 可以在公开帖中单独写一行 `Screenshot: <绝对路径> | <说明>`。每步使用不同文件，文件须已存在于该概览目录内，格式为 `.png`、`.jpg`、`.jpeg` 或 `.webp`，单张不超过 8 MiB。Pi 记录最近最多 24 个路径，说明最多 80 个字符。终端显示说明，网页看板可显示图片。Pi 不自动截屏或复制图片。

## 在浏览器查看看板

启动 Swarm 后，在 Pi 中输入 `/swarm web`。本机有图形桌面时，Pi 会尝试打开系统默认浏览器（SSH 和 CI 环境除外）。如果没有自动打开，把 Pi 显示的完整地址粘贴到同一台机器的浏览器中。再次执行该命令会复用同一看板，无需 narrator，也不额外调用模型。

网页实时显示概览、成员状态和阻塞。消息流和 `@` 提及关系图涵盖最近一次显式启动 `/swarm <任务>` 后发布的公开帖，最多取最近 80 条，也包括此后才发出的旧任务回复。可暂停刷新、搜索帖子或按成员筛选。选择时间线中的截图可查看大图，按 `Esc` 关闭。网页不能发消息、运行命令或更改 Swarm。

**请勿分享或转发访问地址。** Pi 只在 `127.0.0.1` 的随机端口监听。能访问该端口并持有完整地址的人无需登录即可查看公开内容和已收录的截图。网页不提供私聊或工具调用记录，但公开帖或图片中的敏感信息仍可能被看到。

关闭标签页或完成任务不会关闭网页服务。用 `/swarm web stop` 单独停止服务。切换会话或会话分支、重载扩展、退出 Pi 或执行 `/swarm stop` 也会关闭服务。

## 查看成员

详情页显示分派任务、可用工具，并按会话顺序列出可见消息和工具调用。用 `↑` / `↓`、`PgUp` / `PgDn` 或 `Ctrl+Home` / `Ctrl+End` 移动；`Space` 展开或折叠选中项，`Ctrl+O` 展开或折叠全部，`Esc` 返回。重载历史后可能没有会话 ID、工具清单等实时信息，界面不会猜测。

![成员详情，显示分派任务和执行轨迹，read 工具的结果已展开](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/agent.png)

## 查看 Git 改动

`/diff` 打开当前 Git 工作树的只读查看器，无需启动 Swarm。暂存、未暂存和未跟踪的改动分别显示，补丁带行号，并用颜色标记删除和新增。用 `↑` / `↓` 选文件，`Enter` 打开，`←` / `→` 切换文件，`PgUp` / `PgDn` 翻页，`Esc` 返回或关闭。

![Git 改动查看器，显示带行号的补丁和红色删除行、绿色新增行](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/diff.png)

## 模型、权限与限制

- **协调工具。** 若使用工具白名单，需允许 `swarm`、`post_to_board`、`read_board`、`swarm_wait`。支持 Pi 的 `codemode`-only 模式：协调者通过 `codemode` 调用 Swarm，以文本结束当前轮次来等待。worker 使用自身获准的工具。每次显式发起 `/swarm <任务>` 后，协调者必须先分派工作（添加 worker 或在看板点名已有 worker），才能使用标准工作区工具或调用 `finish`。
- **Worker 默认工具。** Worker 可以调用 `read_board`、`post_to_board`、`swarm_wait`。工作区工具从 Pi 按名称选取：`read`、`ls`、`find`、`grep`、`bash`、`edit`、`write`，调用沿用 Pi 的工具钩子。其他名称的插件或 MCP 工具需显式配置；若 Pi 扩展以同名工具替换了允许项，则使用 Pi 中的实际实现。Worker 之间不能私信，也不能递归委派。只读 worker 的工作区工具仅限前四项。用户允许的情况下，需要运行测试的 verifier 使用普通 worker 的工具，由任务说明约束其不修改产品文件。停滞监测成员仅有三个看板工具，不能向用户提问，也不能使用工作区工具。
- **权限。** 常规文件检查限于 worker 的工作目录。Swarm 不为命令或写入额外弹窗审批；如果 Pi 不拦截，操作即可执行，包括非交互模式。**独立工作副本不是安全沙箱。**
- **工作副本。** Git 副本使用临时工作树和分支，带入暂存、未暂存及未被忽略的未跟踪文件。非 Git 副本上限为 100,000 项、4 GiB。先核对交付再移除成员。移除成员时可清理干净的 Git 工作树；分支、有改动的副本和普通目录副本会保留。完成或停止 Swarm 不会清理所有副本。
- **隐私。** 看板帖子和成员会话随 Pi 会话保存。私信并不等于加密或访问隔离。切换模型或显式从成员 fork 会话时，可能带入包括私信在内的成员历史。不要发送密钥。
- **容量。** 最多 12 名 worker，另有协调者、monitor 和可选的 narrator。模型报错会暂停该 worker，不自动重试。仍受模型上下文长度和额度限制。

## 为所有子代理追加工具

在 `~/.pi/agent/settings.json` 或受信项目的 `.pi/settings.json` 中填入 Pi 工具的准确名称，修改后执行 `/reload`。项目列表会覆盖全局列表。不配置或设为 `[]` 时使用默认工具。

```json
{
  "swarm": { "extraTools": ["web_search", "mcp__docs__lookup"] }
}
```

**只添加你愿意授权给所有角色的可信工具。** 普通 worker、只读 worker、monitor 和 narrator 都会在默认工具后追加这些工具，协调者不受影响。内置工作区工具的权限不变，但外部工具仍可能写入或发送数据。即使使用独立工作副本，外部工具也会由 Pi 按原参数调用，相对路径可能指向主工作区。

每次唤醒时，Swarm 只从 Pi 可调用的工具（`ctx.tools`）中选取：已启用的 `direct` 工具及已注册的 `codemode` 或 `deferred` 工具。Swarm 不会主动启用工具，会跳过重复、不可用和保留的名称（内置工具、Swarm 控制、委派及消息工具），调用沿用 Pi 的工具钩子。恢复会话后，协调者首次调用 Swarm 工具前，子代理只有角色自带的看板或概览工具。下次唤醒后可通过 `/agents` 查看工具清单。

## 开发验证

```sh
npm ci
npm run check
npm test
```

测试使用模拟模型流和临时 Git 仓库，不需要 API 密钥。[MIT 许可证](LICENSE)。
