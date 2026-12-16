# Antigravity Swarm: reference and Pi differences

This comparison uses Google's [Swarm guide](https://antigravity.google/docs/swarm.md), [CLI reference](https://antigravity.google/docs/cli/reference/), [subagent guide](https://antigravity.google/docs/subagents/?tab=cli), and [changelog](https://antigravity.google/docs/changelog.md). The changelog for **1.5.13** says Swarm stopped being offered as a model-selectable skill to prevent unrequested launches and excess quota use; `/swarm` remained available.

Antigravity CLI **1.5.31** bundles `native_swarm`, `native_swarm_coordination`, and `native_swarm_sizing` (all named `swarm` in their metadata), plus `swarm_monitor`, `swarm_narrator`, and `swarm_pane`. Their presence does not establish which coordination variant the CLI loads for a given run. They are built-in resources, not user-installed skills. This project ships its own instructions, not the Antigravity skill files.

## Which roles start?

Antigravity’s coordination instructions tell the coordinator to add observers only if it can see their skills. In the 1.5.31 default agent configuration, the Overview option can expose `swarm_pane` in CLI and Hub, the narrator option targets Hub, and monitoring has its own switch. This describes available paths, not the experiment settings for any account. The pane instructions tell the coordinator to use the built-in Overview instead of adding a narrator unless requested. The presence of a Web sidecar does not imply that every CLI session launches a narrator or renders HTML.

Pi follows the pane workflow without depending on Antigravity flags, services or files:

- [Pane](../resources/swarm_pane/SKILL.md) runs as instructions in the coordinator's prompt, not a worker. Board data powers the terminal Overview even without an extra model call for a summary.
- [Monitor](../resources/swarm_monitor/SKILL.md) joins with the first worker. Antigravity's monitor instructions use a three-minute daemon schedule and can prompt an individual worker. Pi checks inactivity locally and wakes the monitor to assess an idle, unfinished swarm after about three minutes without progress. It is instructed to alert only `@coordinator`.
- [Narrator](../resources/swarm_narrator/SKILL.md) requires an explicit `swarm({action:"add",name:"narrator"})`. The coordinator is instructed to do this only at the user's request; there is no language-based authorization check. Public updates can wake the narrator. Unlike Antigravity's file-writing workflow, Pi defaults to limiting it to reading public state, submitting a summary and waiting. Neither observer does assigned project work. Both consume model quota when they run.

## Coordination and lifecycle

- The [Pi coordination skill](../resources/pi-swarm-coordinator/SKILL.md) adapts the practices of assigning independent work first where it unlocks other work, making handoffs easy to integrate and check, referring to board posts by ID, resolving stalls promptly, and reusing waiting workers. The Antigravity variants differ on how much work the coordinator does directly and when to add a verifier. In Pi, the coordinator delegates implementation and testing; independent review depends on the user's request, risk, and integration needs.
- `/swarm <task>` activates the skill for the coordinator. It remains in effect on follow-ups and when a previously active session is restored. It is not registered as a general Pi `/skill:` command and cannot start a swarm by itself.
- In Pi, `finish` records the completed task and keeps the team on standby. Unaddressed follow-ups go to the same coordinator. `/swarm stop` cancels any running workers and restores normal behavior for subsequent turns. These routing and restoration details describe Pi, not Antigravity guarantees.
- Each explicit `/swarm <task>` requires dispatch to a real worker before standard coordinator workspace calls or `finish`. Planning and adding observers do not count. In `codemode`-only mode the coordinator uses `tools.swarm(...)`, including for `finish`; ending with text parks the turn but does not complete the task.

## Pi Overview data

The coordinator can set a `plan` through `swarm` action `plan`: a short `goal` (`title`, `line`), `tasks` keyed by worker name and 1–6 `threads` grouping those names by outcome. Each worker assigned to the current task belongs to exactly one group; earlier teammates can remain on standby outside the plan. Without a plan, the board supplies a default grouping. Worker posts supply progress and blockers. An optional `publish_overview` update carries a `running_summary` of at most 240 characters and `as_of_seq` for the current board head; a new post makes the old summary stale.

For saved sessions, `swarm` action `status` reports the directory under `swarm/<session-id>/<swarm-id>/` next to the Pi session file. The extension writes `plan.json` and `view.json` there, replacing each file atomically. Each must be under 64 KiB. These are generated snapshots, not configuration files. Pi does not load narrator-generated HTML, preference files or Antigravity’s sidecar. In-memory sessions use the board directly without exports.

The screenshot timeline indexes worker posts with a standalone `Screenshot: <absolute path> | <caption>` line. Use existing PNG, JPEG (`.jpg` or `.jpeg`) or WebP files of at most 8 MiB whose real paths stay inside the reported directory, not Antigravity's `brain` tree. Pi checks file signatures rather than decoding images. The index holds up to 24 recent paths with captions up to 80 characters; the terminal shows captions and the optional browser view can show images. Public text and paths may appear in both session history and exports, so leave sensitive data out.

## Pi browser dashboard

`/swarm web` starts a read-only HTTP server inside Pi, not an Antigravity Hub panel. It serves bundled HTML, CSS and JavaScript and streams public snapshots using server-sent events. The page works without a narrator or an exported `view.json`. The feed takes up to 80 of the latest public posts made since the most recent explicit `/swarm <task>`, clipped to 1,000 characters each. The cutoff is by posting time, so later replies to earlier assignments can appear. The mention graph uses that window. The server filters screenshot declarations and obvious file paths from posts and omits direct messages, tool history, working directories and raw errors. The browser gets image URLs for indexed screenshots, not a file browser.

The server binds to a random port on `127.0.0.1` and uses a random path. Keep the complete URL private: it grants access without a separate login to anyone who can reach the listener. Public posts and screenshot contents are not a safe place for secrets. Pi reports the URL via a TUI or RPC notification, or on stderr in print and JSON modes. It tries to open the default browser on macOS, Windows and graphical Linux desktops (`DISPLAY` or `WAYLAND_DISPLAY`), skipping SSH and CI. Repeating `/swarm web` reuses the server. It remains available on standby until `/swarm web stop`, `/swarm stop`, a session or session-branch switch, extension reload or Pi shutdown. Run `/swarm web` again to start a new listener.

## Worker tools in Pi

| Role | Default tools |
| --- | --- |
| Worker | `read_board`, `post_to_board`, `swarm_wait`, and the available Pi workspace tools among `read`, `ls`, `find`, `grep`, `bash`, `edit`, and `write`. |
| `readOnly: true` | Same board tools; workspace tools limited to available `read`, `ls`, `find`, and `grep`. No shell, including for tests. |
| Verifier who needs to run tests | If the user permits it, a regular worker with a brief to inspect and test without editing product files. `bash` is available only if permitted in Pi. |
| Stall monitor | `read_board`, `post_to_board`, `swarm_wait`. No scheduling or workspace tools. |
| Optional narrator | `read_board`, `read_overview`, `publish_overview`, `swarm_wait`. No posting or workspace tools. |

When a worker needs a decision, it posts the blocker to `@coordinator` and parks. The coordinator can ask the user; the user can still message a worker directly with `@member message`. Swarm leaves tool approvals to Pi and its hooks; it does not implement Antigravity’s `Alt+J` or `Ctrl+K` approval shortcuts.

Antigravity documents common file and command tools for ordinary subagents and describes additional capabilities in its Swarm resources. Those are not promises that every role or CLI version shares the same allowlist. Pi filters the workspace allowlist by tool name and preserves Pi’s tool hooks. If a Pi extension overrides an allowed name, the configured implementation is used. [swarm.extraTools](../README.md#extra-tools-for-all-subagents) adds explicitly trusted, callable plugin or MCP tools to every role above, including read-only workers and both observers. Their built-in limits do not constrain external tools. Pi Swarm does not expose recursive delegation, private agent-to-agent messaging, or scheduling tools. A separate working copy does not sandbox commands.
