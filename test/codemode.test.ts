import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import swarmExtension from "../index.ts";

test("codemode-only keeps workers and their tools available after finish until /swarm stop", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-code-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider();
  await writeFile(join(cwd, "settings.json"), JSON.stringify({
    defaultTools: ["+codemode"], codemode: { mode: "only" }, swarm: { extraTools: ["lookup", "inactive"] },
  }));
  const settingsManager = SettingsManager.create(cwd, cwd);
  const calls: string[] = [];
  const queries: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [
      createCodemodeExtension(), swarmExtension,
      (pi) => {
        pi.registerProvider(faux.provider);
        for (const name of ["lookup", "inactive"]) pi.registerTool({
          name, label: name, description: name, parameters: Type.Object({ query: Type.String() }),
          exposure: name === "lookup" ? "deferred" : "direct", defaultActive: false,
          prepareArguments: (args) => ({ query: `${(args as { query: string }).query}!` }),
          async execute(_id, { query }) {
            queries.push(query);
            return { content: [{ type: "text", text: "found" }], details: {} };
          },
        });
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
    call("lookup", { query: "proof" }),
    call("write", { path: "proof", content: "ok" }),
    call("bash", { command: "printf '!' >> proof" }),
    call("swarm_wait"),
    call("bash", { command: "printf '?' >> proof" }),
    call("swarm_wait"),
    call("swarm_wait"),
  ];
  const coordinator = [
    call("codemode", { code: 'return await tools.swarm({action:"add",name:"dev",brief:"write proof"})' }),
    fauxAssistantMessage("Started."),
    call("codemode", { code: 'return await tools.swarm({action:"finish",summary:"done"})' }),
    fauxAssistantMessage("Done."),
    call("codemode", { code: 'return await tools.post_to_board({message:"@dev follow up"})' }),
    fauxAssistantMessage("Followed up."),
    call("codemode", { code: 'return await tools.post_to_board({message:"@nobody check"})' }),
    fauxAssistantMessage("Ready."),
    call("codemode", { code: 'return await tools.swarm({action:"finish",summary:"solo"})' }),
    call("codemode", { code: 'return await tools.post_to_board({message:"@dev check"})' }),
    fauxAssistantMessage("Assigned."),
    fauxAssistantMessage("Normal mode."),
  ];
  const declarations: string[][] = [];
  faux.setResponses(Array.from({ length: 19 }, () => ({ messages }) => {
    const names = getCurrentTools(messages).map((tool) => tool.name);
    if (names.includes("swarm_wait")) {
      assert.equal(names.at(-1), "lookup");
      assert.ok(!names.includes("inactive"));
      return worker.shift()!;
    }
    declarations.push(names);
    return coordinator.shift()!;
  }));
  await session.prompt("/swarm write proof");
  await session.waitForIdle();
  assert.deepEqual(declarations[0], ["codemode"]);
  assert.equal(await readFile(join(cwd, "proof"), "utf8"), "ok!");
  assert.deepEqual(calls, ["codemode", "swarm", "lookup", "write", "bash"]);
  assert.deepEqual(queries, ["proof!"]); // Pi prepares the plugin arguments exactly once.
  assert.ok(!session.getActiveToolNames().includes("lookup"));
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
  await session.prompt("/swarm new task");
  await session.waitForIdle();
  await session.reload();
  await session.prompt("Reuse the worker");
  await session.waitForIdle();
  assert.deepEqual(lifecycle(), ["start", "complete", "resume"]);
  assert.match(JSON.stringify(session.messages.filter((m) => m.role === "toolResult")), /Assign a worker first/);
  await session.prompt("/swarm stop");
  await session.reload();
  assert.deepEqual(lifecycle(), ["start", "complete", "resume", "finish"]);
  assert.deepEqual(session.getActiveToolNames(), initial.filter((n) => n !== "edit").concat("grep"));
  await session.prompt("A normal message");
  await session.waitForIdle();
  assert.equal(worker.length + coordinator.length, 0);
});
