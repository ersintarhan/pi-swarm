# Antigravity Swarm: reference and Pi differences

This comparison uses Google's [Swarm guide](https://antigravity.google/docs/swarm.md), [CLI reference](https://antigravity.google/docs/cli/reference/), [subagent guide](https://antigravity.google/docs/subagents/?tab=cli), and [changelog](https://antigravity.google/docs/changelog.md). The changelog for **1.5.13** says Swarm stopped being offered as a model-selectable skill to prevent unrequested launches and excess quota use; `/swarm` remained available.

The built-in resource manifest from Antigravity CLI **1.5.30** lists `native_swarm`, `native_swarm_coordination`, and `native_swarm_sizing` (all named `swarm` in their metadata), plus `swarm_monitor`, `swarm_narrator`, and `swarm_pane`. Their presence does not establish which coordination variant the CLI loads for a given run. They are built-in resources, not user-installed skills. This project ships its own instructions, not the Antigravity skill files.

## Coordination and lifecycle

- The [Pi coordination skill](../resources/pi-swarm-coordinator/SKILL.md) adapts the practices of assigning independent work first where it unlocks other work, making handoffs easy to integrate and check, referring to board posts by ID, resolving stalls promptly, and reusing waiting workers. The Antigravity variants differ on how much work the coordinator does directly and when to add a verifier. In Pi, the coordinator delegates implementation and testing; independent review depends on the user's request, risk, and integration needs.
- `/swarm <task>` activates the skill for the coordinator. It remains in effect on follow-ups and when a previously active session is restored. It is not registered as a general Pi `/skill:` command and cannot start a swarm by itself.
- In Pi, `finish` records the completed task and keeps the team on standby. Unaddressed follow-ups go to the same coordinator. `/swarm stop` cancels any running workers and restores normal behavior for subsequent turns. These routing and restoration details describe Pi, not Antigravity guarantees.
- Pi checks for stalls in the extension itself. The monitor reads the board and posts a specific blocker to the coordinator; it gets no scheduling or workspace tools. The Antigravity narrator and pane resources are for its Overview and are not part of this integration.

## Worker tools in Pi

| Role | Tools |
| --- | --- |
| Worker | `read_board`, `post_to_board`, `swarm_wait`, and the available Pi workspace tools among `read`, `ls`, `find`, `grep`, `bash`, `edit`, and `write`. |
| `readOnly: true` | Same board tools; workspace tools limited to available `read`, `ls`, `find`, and `grep`. No shell, including for tests. |
| Verifier who needs to run tests | If the user permits it, a regular worker with a brief to inspect and test without editing product files. `bash` is available only if permitted in Pi. |
| Stall monitor | `read_board`, `post_to_board`, `swarm_wait`. No user-question tool. |

When a worker needs a decision, it posts the blocker to `@coordinator` and parks. The coordinator can ask the user; the user can still message a worker directly with `@member message`. Swarm leaves tool approvals to Pi and its hooks; it does not implement Antigravity’s `Alt+J` or `Ctrl+K` approval shortcuts.

Antigravity documents common file and command tools for ordinary subagents and describes additional capabilities in its Swarm resources. Those are not promises that every role or CLI version shares the same allowlist. Pi filters the workspace allowlist by tool name and preserves Pi’s tool hooks. It does not inherit other plugin or MCP tool names, but if a Pi extension overrides an allowed name, the configured implementation is used. Pi Swarm does not expose recursive delegation, private agent-to-agent messaging, or scheduling tools. A separate working copy does not sandbox commands.
