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

test("codemode-only keeps Pi tools callable during Swarm and respects loadout changes on exit", async (t) => {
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
  ];
  const coordinator = [
    call("codemode", { code: 'return await tools.swarm({action:"add",name:"dev",brief:"write proof"})' }),
    fauxAssistantMessage("Started."),
    call("codemode", { code: 'return await tools.swarm({action:"finish",summary:"done"})' }),
    fauxAssistantMessage("Done."),
  ];
  const declarations: string[][] = [];
  faux.setResponses(Array.from({ length: 7 }, () => ({ messages }) => {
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
  await session.reload();
  await session.prompt("finish");
  assert.equal(calls.at(-1), "swarm");
  assert.deepEqual(session.getActiveToolNames(), initial.filter((n) => n !== "edit").concat("grep"));
});
