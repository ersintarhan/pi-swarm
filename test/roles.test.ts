import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { OverviewView } from "../overview.ts";
import swarmExtension from "../index.ts";

const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const manage = (args: object) => call("codemode", { code: `return await tools.swarm(${JSON.stringify(args)})` });

test("codemode-only: public projection, opt-in summary and screenshots survive reload without new calls", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-roles-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider();
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode: "only" } });
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [createCodemodeExtension(), swarmExtension, (pi) => pi.registerProvider(faux.provider)],
  });
  await loader.reload();
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader: loader, model: faux.getModel(), sessionManager,
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "print" });
  const turn = async (text: string) => {
    await session.prompt(text);
    await session.waitForIdle();
  };
  const plan = {
    goal: { title: "Check cards", line: "Inspect layout" }, tasks: { dev: "Check cards" },
    threads: [{ id: "layout", title: "Layout", goal: "Validate cards", tasks: ["dev"] }],
  };
  const coordinator = [
    manage({ action: "add", name: "dev", brief: "Inspect the cards" }),
    manage({ action: "plan", plan }), manage({ action: "status" }), fauxAssistantMessage("Assigned"),
    call("codemode", { code: 'return await tools.post_to_board({ message: "@dev Show the result" })' }),
    fauxAssistantMessage("Requested"),
    manage({ action: "add", name: "narrator" }), fauxAssistantMessage("Enabled"),
    manage({ action: "finish", summary: "Verified" }), fauxAssistantMessage("Finished"),
  ];
  const worker = [call("swarm_wait")];
  const narrator = [
    call("read_overview"), call("publish_overview", { running_summary: "Stale", as_of_seq: 0 }),
    call("publish_overview", { running_summary: "Layout checked #4", as_of_seq: 4 }), call("swarm_wait"),
  ];
  const contexts: string[] = [];
  faux.setResponses(Array.from({ length: 24 }, () => ({ messages }) => {
    const tools = getCurrentTools(messages).map((tool) => tool.name).sort();
    if (tools.includes("publish_overview")) {
      assert.deepEqual(tools, ["publish_overview", "read_board", "read_overview", "swarm_wait"]);
      contexts.push(JSON.stringify(messages));
      return narrator.shift()!;
    }
    if (tools.includes("swarm_wait")) return worker.shift()!;
    assert.deepEqual(tools, ["codemode"]);
    return coordinator.shift()!;
  }));
  await turn("/swarm check cards");
  assert.equal(contexts.length, 0);
  const status = session.messages.filter((m) => m.role === "toolResult").at(-1)!;
  const text = status.content.map((part) => part.type === "text" ? part.text : "").join("");
  const dir = text.match(/Overview and screenshots: ([^\n"\\]+)/)?.[1];
  assert.ok(dir);
  assert.ok(dir.startsWith(join(cwd, "sessions", "swarm", sessionManager.getSessionId())));
  // Changes in quick succession are written together, shortly after the first.
  const exported = () => new Promise((resolve) => setTimeout(resolve, 600));
  const view = async (): Promise<OverviewView> => {
    await exported();
    return JSON.parse(await readFile(join(dir, "view.json"), "utf8"));
  };
  await exported();
  assert.deepEqual(JSON.parse(await readFile(join(dir, "plan.json"), "utf8")), plan);
  const file = join(dir, "card.png");
  await writeFile(file, Buffer.from("89504e470d0a1a0a", "hex"));
  worker.push(call("post_to_board", { message: `Screenshot: ${file} | Card fixed`, status: "done" }), call("swarm_wait"));
  await turn("Show me the result");
  worker.push(fauxAssistantMessage("PRIVATE response"));
  await turn("@dev PRIVATE inspect your previous work");
  await turn("Enable narrator");
  assert.equal(contexts.length, 4);
  assert.doesNotMatch(contexts.join(""), /PRIVATE/);
  assert.match(contexts.at(-1)!, /Stale Overview/);
  assert.equal((await view()).running_summary, "Layout checked #4");
  await session.reload();
  assert.equal((await view()).running_summary, "Layout checked #4");
  assert.deepEqual((await view()).reel.frames, [{ path: file, caption: "Card fixed", seq: 4 }]);
  await turn("Finish");
  assert.equal((await view()).completed, true);
  coordinator.push(fauxAssistantMessage("Yes, it is ready."));
  await turn("Is it ready?");
  assert.equal((await view()).completed, true);
  await turn("/swarm stop");
  assert.equal(contexts.length, 4);
  assert.equal(coordinator.length, 0);
});
