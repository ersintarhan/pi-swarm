import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests must not read the developer's own swarm.json or touch real working copies.
const dir = mkdtempSync(join(tmpdir(), "pi-swarm-agent-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.XDG_STATE_HOME = join(dir, "state");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
