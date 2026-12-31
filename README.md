# pi-swarm

English · [简体中文](README.zh-CN.md)

> A fork of [pi-swarm-board](https://github.com/marshamonkey25-hue/pi-swarm-board) by marshamonkey25-hue. It adds [models by role](#models-by-role), worker [compaction](#worker-compaction) and [checkpoints](#worker-checkpoints), [retries and fallback models](#rate-limits-and-fallback-models), and working copies that survive a restart. It is still being tested on real work.

Run parallel workers in a Pi session. The main conversation coordinates the work; workers use separate model contexts and report on a shared board. You can inspect each worker’s tool calls and review uncommitted Git changes without leaving Pi.

![Swarm Board with pixel bees, the worker roster, recent posts, and an open Message pane](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/board.png)

Inspired by [Swarm in Antigravity CLI](https://antigravity.google/docs/swarm/). This is an independent Pi extension, not an official port. It does not require Antigravity or provide its app, remote sandbox, or cloud sync. [View screenshots on GitHub](https://github.com/marshamonkey25-hue/pi-swarm-board/tree/main/docs/screenshots).

## Install and start

Tested with Pi 1.10.0 (`@earendil-works`), Node.js 26, and Linux. The extension uses your existing Pi model configuration and credentials; no build is required.

```sh
pi install git:github.com/ersintarhan/pi-swarm
```

Restart Pi after installing. Update with `pi update`. Remove the original pi-swarm-board first, because both register `/swarm`: `pi remove npm:@marshamonkey25/pi-swarm-board`.

**From source:** To try this checkout, run `npm ci` and `pi -e ./index.ts` in the repository instead of loading the published extension.

In Pi, explicitly start a swarm with a task. `/swarm` automatically loads an original coordination skill adapted from Antigravity’s built-in Swarm practices: prioritize work that unblocks other workers, verify integrated changes, and keep the team on standby. Swarm loads role instructions only where needed, not as global `/skill:` commands. [Comparison with Antigravity CLI](docs/antigravity-swarm.md).

For example:

```text
/swarm Ask two read-only workers to inspect startup and configuration loading. Have a verifier check their findings, then summarize the top three improvements with file and line references.
```

Workers default to the current model and share the current workspace. Each uses its own model calls and quota. Ask the coordinator for a different available model, read-only workers, or separate working copies when needed. The coordinator’s model decides how to divide, verify, and merge work; verification is not an enforced approval gate.

## Use the board

| Command or shortcut | Action |
| --- | --- |
| `/swarm board`, `Alt+S` | Open the board. You can also select the Swarm row with `↓` in an empty editor and press `Enter`. |
| `/swarm web` | Open or reuse the local, read-only dashboard and show its URL. |
| `/swarm web stop` | Stop the dashboard server without stopping the swarm. |
| `Alt+X` | Hide the status row while the coordinator is idle. A new post brings it back. |
| `/agents`, or `o` on a Roster member | Inspect that worker’s assignment, tool list, and trajectory. |
| `@worker your message` | Write directly to a named worker without automatically posting it to the board. Unaddressed messages go to the coordinator. |
| `/swarm stop` | Cancel running workers and leave Swarm; keep board history and file changes. |

**Message pane:** Starting in 0.1.5, `Alt+S` opens Message each time while Posts keeps focus. Press `Enter` in Posts to open or close Message. Opening the board with `/swarm board` or `Enter` on the status row still starts with Message closed.

- **Navigate:** `Tab` / `Shift+Tab` switches panes. `j` / `k` moves in list order; arrow keys move by row and column in the Roster grid. `g` / `G` jumps to the start or end. In Pi fullscreen mode, the mouse wheel moves one item at a time in the focused Roster or Posts pane without switching focus. In regular mode, the terminal handles the wheel.
- **Inspect:** In Roster, `Enter` toggles member details. In Posts, `Space` expands a post. `[` / `]` selects the previous or next post; `f` toggles follow, `p` filters by member, and `z` zooms the current pane. Killed workers leave the Roster and only their number stays in its heading; `x` shows or hides them, for example to open an old conversation with `o`. `Esc` goes back; `q` closes the board.
- **Display:** Kitty graphics support enables pixel bees that flap while working, plus Roster cards when space permits. Other terminals show static bee emoji; narrow views use a compact roster. Swarm titles, briefs, and board posts follow the user’s language, while UI labels remain in English.

Workers can wake one another with public `@member`, `@group`, or `@all` board mentions. Reading the board leaves out what a worker wrote or already received this way. A worker that is already working sees a mention after its current tool call; your private messages wait until it finishes its turn. If a worker needs a decision, it reports the blocker to `@coordinator` on the board and waits; the coordinator asks the user if needed. After the coordinator marks the task complete, the status row shows **Done** and the team waits without polling the model. Send a follow-up to reuse the team. Reopening a saved Pi session restores the current branch’s history without replaying interrupted tools.

## Track progress in Overview

Open `/swarm board` at least 54 columns wide with room for the Overview. Pi uses public assignments and posts to show progress and blockers, plus a summary and recent screenshot captions when space permits. `swarm_pane` guides the coordinator in grouping work by outcome; it adds no agent. Without a plan, the board lists individual tasks.

- **Default:** The first worker brings in `monitor`. After about three minutes without progress on an idle, unfinished task, Pi can wake it to check for a stall and alert `@coordinator`. Waiting does not poll a model; a check uses model quota.
- **Optional:** Ask explicitly, e.g. `/swarm Audit startup and add a narrator to summarize progress.` The coordinator must add `narrator` by name; Pi does not parse your request to enable it. This extra agent can use quota on public updates. By default it can read the public board and Overview, publish a short summary and wait. It cannot post, work on files or approve completion. Neither observer counts toward task progress.

**Local files.** In saved sessions, ask the coordinator for the Overview directory via `swarm` action `status`. Pi exports `plan.json` and `view.json` under `swarm/<session-id>/<swarm-id>/` beside the session file. These snapshots can include public text and absolute paths, not direct chat histories. In-memory sessions have no export or screenshot directory.

**Screenshots.** For visual changes, a worker with permission to save images can flag a step in a public post on its own line: `Screenshot: <absolute path> | <caption>`. Use a distinct existing `.png`, `.jpg`, `.jpeg` or `.webp` file (≤8 MiB) inside that Overview directory. Pi indexes up to 24 recent paths, with captions limited to 80 characters. The terminal shows captions; the web dashboard can display the images. Pi does not capture or copy screenshots.

## Watch in a browser

After starting a swarm, enter `/swarm web` in Pi. On a local desktop, Pi tries to open the default browser (except over SSH or in CI). If it does not open, paste the full URL Pi shows into a browser on the same machine. Run the command again to reopen the same dashboard. No narrator or extra model call is needed.

The page updates live with the Overview, member status and blockers. The feed and mention graph cover up to 80 recent public posts made since the latest explicit `/swarm <task>`, including late replies from earlier assignments. Pause updates, search posts or filter by member. Select a screenshot to enlarge it; press `Esc` to close it. The dashboard cannot send messages, run commands or change the swarm.

**Keep the URL private.** Pi listens only on `127.0.0.1` at a random port. Anyone who can reach it with the full URL can view public board content and indexed screenshots without signing in. Direct chats and tool transcripts are not part of the feed, but secrets posted publicly or visible in images are still visible. Do not share or forward the link.

Closing a tab or completing a task leaves the server running. Use `/swarm web stop` to stop just the server. Switching sessions or session branches, reloading the extension, exiting Pi or running `/swarm stop` also shuts it down.

## Inspect a worker

The detail view shows the assignment, available tools, and visible messages and tool calls in session order. Navigate with `↑` / `↓`, `PgUp` / `PgDn`, or `Ctrl+Home` / `Ctrl+End`. `Space` toggles the selected item, `Ctrl+O` expands or collapses all items, and `Esc` goes back. A reloaded transcript can lack live details such as a session ID or tool list; the view does not invent them.

![Worker detail showing the assignment and a trajectory with the read result expanded](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/agent.png)

## Review Git changes

`/diff` opens a read-only viewer for the current Git worktree, even when no swarm is active. Staged, unstaged, and untracked changes are shown separately, with line numbers and colored additions and deletions. Use `↑` / `↓` to select a file, `Enter` to open it, `←` / `→` to switch files, `PgUp` / `PgDn` to page through a patch, and `Esc` to go back or close.

![Git diff viewer showing a numbered patch with red deletions and green additions](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/diff.png)

## Models, permissions, and limits

- **Coordinator tools.** With a tool allowlist, allow `swarm`, `post_to_board`, `read_board`, and `swarm_wait`. Pi’s `codemode`-only mode is supported: the coordinator calls Swarm through `codemode` and ends its turn with text to wait. Workers use their own allowed tools. For each explicit `/swarm <task>`, the coordinator must assign a worker (add one or mention an existing one on the board) before using standard workspace tools or calling `finish`.
- **Default worker tools.** Workers can `read_board`, `post_to_board`, and `swarm_wait`. Their workspace tools come from Pi’s available `read`, `ls`, `find`, `grep`, `bash`, `edit`, and `write` by name, and run through Pi’s tool hooks. Other plugin and MCP tool names are opt-in; if a Pi extension replaces an allowed tool by name, Pi’s replacement applies. Workers cannot message one another privately or delegate further. Read-only workers get just the first four workspace tools. When the user permits it, a verifier who needs to run tests uses the regular worker tools and is instructed not to edit product files. The stall monitor gets just the three board tools, with no user questions or workspace access.
- **Permissions.** `read`, `ls`, `find` and `grep` are confined to the workspace and the role’s skills for read-only workers. Workers with `bash` can read any file you can. Swarm adds no approval prompts for commands or writes. If Pi does not block them, they can run, including in non-interactive mode. **A separate working copy is not a sandbox.**
- **Working copies.** Git copies use worktrees and branches, carrying staged, unstaged, and non-ignored untracked files. Non-Git copies are limited to 100,000 entries and 4 GiB. Copies live on disk under `~/.local/state/pi-swarm/worktrees` (or `$XDG_STATE_HOME`), so uncommitted work survives a restart. They are cleaned up when a worker is removed, on `/swarm stop`, and, for ended sessions, when a new swarm starts. Only a Git worktree with no uncommitted or untracked files and no commit outside a branch is removed; ignored files such as build output go with it, and its branch is deleted once merged. Everything else is kept and listed. If a resumed worker’s clean worktree was removed, it is recreated from its branch.
- **Storage.** Worker conversations are kept in `swarm/<session id>/` beside the session file, and the session only records where. This keeps long sessions fast. If you copy or move a session, take that folder along; without it, workers continue from their summary and the board, and are told that something is missing. Deleting a session in Pi leaves the folder behind. Sessions from older versions still work but don’t shrink, and sessions without a file keep everything in memory.
- **Privacy.** Board posts are saved in the Pi session and worker conversations beside it. Direct messages are not encrypted or access-isolated. Switching models or explicitly forking a conversation can carry that worker’s history, including private messages. Do not send secrets.
- **Capacity.** Up to 12 workers can join, in addition to the coordinator, monitor and optional narrator. You can [set a lower limit](#limit-the-number-of-workers). Workers retry busy providers and can move to a fallback model; see [Rate limits](#rate-limits-and-fallback-models). Other model errors pause the worker. Model context limits and quotas still apply.

## Models by role

Set defaults in `~/.pi/agent/swarm.json`. A trusted project’s `.pi/swarm.json` overrides it field by field for each role. Both files are optional and are read each time a member is added, so no `/reload` is needed.

```json
{
  "models": {
    "default": { "model": "provider/model-id", "thinking": "medium" },
    "verifier": { "model": "provider/other-id", "thinking": "high" },
    "monitor": { "model": "provider/small-id", "thinking": "off" }
  }
}
```

A role applies to the worker with that name and to names that start with it and a hyphen: `verifier` covers `verifier-2` and `verifier-api`. The longest match wins, and missing fields come from `default`, then from the coordinator’s current model and thinking level. `default` also covers `monitor` and `narrator`. The coordinator is told the configured worker roles so it can name workers accordingly.

A model requested for a worker in the task wins over the file. Models must be available in Pi and, if you use scoped models, within that scope; otherwise adding the worker fails with the reason. Existing workers keep their model.

### Spread workers over several models

A list normally starts every worker on its first model. Add `spread` to share the load between subscriptions:

```json
{ "models": { "default": { "model": ["provider/model-id", "other/model-id", "third/model-id"], "spread": true } } }
```

Each new worker starts on the model whose provider has the fewest live workers, skipping models that reached a limit; ties follow the list. This balances workers, not tokens. A worker keeps its model, and the rest of the list are its fallbacks: when its model reaches a limit, it moves to the least used one. The coordinator sees the list and can pick from it when a task needs a certain model. `spread` applies only to the list it is written with: a role or project with its own `model` list doesn’t inherit it.

### Weighted shares and thinking per model

An entry in a list can also be an object with a `weight`, a `thinking` level or both:

```json
{
  "models": {
    "verifier": {
      "model": [
        { "id": "provider/model-id", "weight": 70 },
        { "id": "other/model-id", "weight": 30, "thinking": "max" }
      ],
      "thinking": "high"
    }
  }
}
```

With weights, each new worker draws the model it starts on, here the first one about 70% of the time, and keeps it. Unlike `spread`, this also shares the load when each swarm has only one worker with that role. It balances workers, not tokens, and a few workers can deviate from the shares. Models that reached a limit in this swarm are skipped. An entry without a weight counts as 1, and `"weight": 0` makes a model only a fallback. If you set `spread` too, it applies only to the choice of fallback.

A model’s own `thinking` applies whenever a worker starts on it or switches to it. The other models use the role’s level. Both work the same for a trusted project’s file.

### Limit the number of workers

`maxWorkers` limits all live workers, and `max` those of one role:

```json
{ "maxWorkers": 4, "models": { "verifier": { "max": 1 }, "hard": { "max": 1 } } }
```

Here a second verifier can’t join, whatever its suffix: `verifier-api` counts too. The coordinator is told the limits, and adding a worker beyond them fails with the reason. Waiting and paused workers count; killed ones, the monitor and the narrator don’t. `max` on `default` counts only workers without a configured role. Workers that are already live stay when you lower a limit.

## Rate limits and fallback models

A busy or unreachable provider is retried with Pi’s own `retry` settings. After a rate limit, all workers on that provider wait together and then continue one after another. Waiting workers still count as working, so the monitor stays quiet.

A used-up quota isn’t retried. Give a role a list of models in `swarm.json` to continue on the next one, with the conversation kept:

```json
{ "models": { "verifier": { "model": ["provider/model-id", "other/model-id"] } } }
```

The same happens when the retries run out. So does a model whose provider refuses requests from Pi (`client_attestation_denied`), without a retry. Swarm notes the change on the board and skips that model for other workers with a fallback, for 5 minutes when it was busy and 30 minutes otherwise. A worker stays on its fallback. Without a list, or for a model you name that isn’t in it, the worker pauses and tells the coordinator why. The coordinator’s own model is handled by Pi and never switched.

A worker’s reply is limited to 40,000 output tokens, because a model can get stuck repeating itself up to its own, much higher limit. When a tool call is cut off, it isn’t run and the worker is told to keep the next reply short. After two in a row it pauses and tells the coordinator.

## Worker compaction

Before each request, Swarm checks the worker’s context against Pi’s own compaction settings, including `compaction.modelOverrides`. When it is nearly full, older messages are replaced by a summary, also in the middle of a long turn. If a provider still reports an overflow, or cuts a reply off because the context is full, the worker compacts and retries once. A history too large for one summary request is summarized in parts. A worker also compacts right after a [checkpoint](#worker-checkpoints) that leaves more than 200K tokens, because its kept tool calls add up over a long assignment. The detail view keeps the whole conversation.

The worker’s own model writes the summary. To use a cheaper one, add `compaction` to either `swarm.json`; a list is tried in order, with the worker’s own model last:

```json
{
  "compaction": { "model": ["provider/small-id", "provider/other-id"] }
}
```

If every model fails, the worker continues with its full context and tries again on its next wake or on an overflow. When there is no room left, it pauses and tells the coordinator to hand over its assignment.

## Worker checkpoints

Workers can save a finished stage with `checkpoint`: a name and a summary of what is done and what they still need. Older tool output and reasoning is then left out of their requests, without a summary by another model. Their tool calls stay, the detail view keeps everything, and a worker can read its checkpoints again, also after a compaction. Less than about 5K tokens of old output isn’t cleared, because it would cost more in prompt cache than it saves.

A worker can also save a checkpoint with its board post, and end its turn with the same call (`checkpoint` and `wait` on `post_to_board`). Each separate call would send its whole context again.

A worker whose context grew by 40K tokens without a checkpoint gets a one-line reminder. It decides itself whether a stage is finished.

## Tools and skills by role

A role in `swarm.json` can also list Pi tools and skills:

```json
{
  "models": {
    "default": { "tools": ["web_search", "web_fetch"] },
    "frontend": { "tools": ["web_search"], "skills": ["svelte-code-writer"] }
  }
}
```

`tools` holds exact Pi tool names and replaces [`swarm.extraTools`](#extra-tools-for-all-subagents) for that role; `[]` gives none. Workers see the name, description and path of each listed skill and read it when it fits; without `skills` they see none. A role’s list replaces the one in `default`, and a project’s list the global one. `monitor` and `narrator` don’t inherit either from `default`. Names that Pi doesn’t have are reported when the worker is added. As with models, changes apply to workers added later.

## Codemode for workers

Workers normally call one workspace tool at a time. With `codemode`, a role reaches them through scripts instead, so one request can make several calls and return only what matters:

```json
{ "models": { "default": { "codemode": true }, "verifier": { "codemode": false } } }
```

Scripts reach only the worker’s own workspace and extra tools, in its own directory and with its read-only limits, and each call still goes through Pi’s hooks. Board tools and `checkpoint` stay separate. This doesn’t depend on codemode in the coordinator’s session. Values kept with `store()` are lost when Pi restarts. Pi runs two scripts at once by default; Swarm raises that to 14 unless `PI_CODEMODE_MAX_WORKERS` is set. The monitor and the narrator never get it.

## Extra tools for all subagents

Add exact Pi tool names to `~/.pi/agent/settings.json` or a trusted project’s `.pi/settings.json`, then run `/reload`. A project list replaces the global list. Omit the setting or use `[]` for the defaults.

```json
{
  "swarm": { "extraTools": ["web_search", "mcp__docs__lookup"] }
}
```

**Use only tools you trust for every role.** Swarm appends these tools to ordinary and read-only workers, the monitor, and the narrator, not the coordinator. This does not expand built-in workspace access, but external tools can still write or send data. Even in a separate working copy, they run through Pi with their original arguments; relative paths may refer to the main workspace.

Each wake checks Pi’s callable tools (`ctx.tools`): active `direct` and registered `codemode` or `deferred` tools. Swarm never activates tools. It skips duplicates, unavailable names and reserved tools (built-ins, Swarm controls, delegation, messaging, and `context`, which would change the coordinator’s own context; workers have [checkpoints](#worker-checkpoints)). Calls go through Pi’s hooks. After restoring a session, only local role tools are available until the coordinator first calls a Swarm tool. Check `/agents` after the next wake.

## Development

```sh
npm ci
npm run check
npm test
```

Tests use simulated model streams and temporary Git repositories. No API key is needed. [MIT License](LICENSE).
