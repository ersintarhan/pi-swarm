---
name: swarm-pane
description: Set up the Overview when coordinating an active Pi Swarm.
license: MIT
---

# Plan the Overview as coordinator

Pi builds the Overview from public board data. In `codemode`, use `await tools.swarm(...)` for the calls below.

- For visible UI changes, check `swarm({action:"status"})` for the screenshot directory. If available and permitted, give the worker taking screenshots that path in the brief. Ask for comparable views without sensitive content, each saved there as a distinct PNG, JPEG or WebP (≤8 MiB) and reported on its own board line: `Screenshot: <absolute path> | <caption up to 80 characters>`.
- The monitor joins automatically. Only if the user explicitly asks for a narrator, add it after assigning real work: `swarm({action:"add",name:"narrator"})`. Neither observer counts as a worker assignment.
- After dispatch, set the public plan in the user's language. Example: `swarm({action:"plan",plan:{goal:{title:"Restore search",line:"Return matches for accented terms"},tasks:{dev:"Normalize input",qa:"Check search results"},threads:[{id:"search",title:"Search",goal:"Find every match",tasks:["dev","qa"]}]}})`.
- Group by outcome in 1–6 threads with stable, unique IDs matching `[a-z0-9-]{1,40}`. Include only workers assigned to the current task, not teammates on standby from earlier tasks. Use each assigned worker’s exact name once in `tasks` and in exactly one thread. Refresh the plan when the goal or assignments change. Leave progress and blockers to board posts. Pi writes the files.
