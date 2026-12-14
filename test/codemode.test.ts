import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import swarmExtension from "../index.ts";

test("codemode-only keeps workers and their tools available after finish until /swarm stop", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-code-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider();
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode: "only" } });
  const calls: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [
      createCodemodeExtension(), swarmExtension,
      (pi) => {
        pi.registerProvider(faux.provider);
        pi.on("tool_call", (event) => { calls.push(event.toolName); });
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader: loader, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  const initial = session.getActiveToolNames();
  const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const worker = [
    call("write", { path: "proof", content: "ok" }),
    call("bash", { command: "printf '!' >> proof" }),
    call("swarm_wait"),
    call("bash", { command: "printf '?' >> proof" }),
    call("swarm_wait"),
  ];
  const coordinator = [
    call("codemode", { code: 'return await tools.swarm({action:"add",name:"dev",brief:"write proof"})' }),
    fauxAssistantMessage("Started."),
    call("codemode", { code: 'return await tools.swarm({action:"finish",summary:"done"})' }),
    fauxAssistantMessage("Done."),
    call("codemode", { code: 'return await tools.post_to_board({message:"@dev follow up"})' }),
    fauxAssistantMessage("Followed up."),
    fauxAssistantMessage("Normal mode."),
  ];
  const declarations: string[][] = [];
  faux.setResponses(Array.from({ length: 12 }, () => ({ messages }) => {
    const names = getCurrentTools(messages).map((tool) => tool.name);
    if (names.includes("swarm_wait")) return worker.shift()!;
    declarations.push(names);
    return coordinator.shift()!;
  }));
  await session.prompt("/swarm write proof");
  await session.waitForIdle();
  assert.deepEqual(declarations[0], ["codemode"]);
  assert.equal(await readFile(join(cwd, "proof"), "utf8"), "ok!");
  assert.deepEqual(calls, ["codemode", "swarm", "write", "bash"]);
  session.setActiveToolsByName(session.getActiveToolNames().filter((n) => n !== "edit").concat("grep"));
  await session.prompt("finish");
  await session.waitForIdle();
  assert.equal(calls.at(-1), "swarm");
  const lifecycle = () => session.sessionManager.getBranch()
    .flatMap((entry) => entry.type === "custom" && entry.customType === "pi-swarm-v1" &&
      entry.data && typeof entry.data === "object" && "type" in entry.data ? [entry.data.type] : [])
    .filter((event) => ["start", "complete", "resume", "finish"].includes(String(event)));
  assert.deepEqual(lifecycle(), ["start", "complete"]);
  await session.reload();
  await session.prompt("Follow up on the same file");
  await session.waitForIdle();
  assert.equal(await readFile(join(cwd, "proof"), "utf8"), "ok!?");
  assert.deepEqual(lifecycle(), ["start", "complete", "resume"]);
  await session.prompt("/swarm stop");
  await session.reload();
  assert.deepEqual(lifecycle(), ["start", "complete", "resume", "finish"]);
  assert.deepEqual(session.getActiveToolNames(), initial.filter((n) => n !== "edit").concat("grep"));
  await session.prompt("A normal message");
  await session.waitForIdle();
  assert.equal(worker.length + coordinator.length, 0);
});
