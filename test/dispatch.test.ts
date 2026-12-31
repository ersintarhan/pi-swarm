import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, type ExtensionUIContext,
  SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import swarmExtension from "../index.ts";

async function fixture(t: TestContext, only: boolean, tui: boolean) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-dispatch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider();
  const settingsManager = SettingsManager.inMemory({
    defaultTools: only ? ["+codemode", "+powershell"] : ["+powershell"],
    codemode: only ? { mode: "only" } : undefined,
  });
  let settled!: () => void;
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [
      createCodemodeExtension(), swarmExtension,
      (pi) => {
        pi.registerProvider(faux.provider);
        pi.on("agent_settled", () => settled());
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader: loader, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());
  const warnings: string[] = [];
  const widgets: unknown[] = [];
  const notify = (message: string) => { warnings.push(message); };
  if (!tui) t.mock.method(console, "error", notify);
  const uiContext = {
    notify, setWidget: (_: string, widget: unknown) => widgets.push(widget), onTerminalInput() {}, addAutocompleteProvider() {}, confirm: async () => true,
  } as unknown as ExtensionUIContext;
  await session.bindExtensions(tui ? { mode: "tui", uiContext } : { mode: "print" });
  const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(
    only ? fauxToolCall("codemode", { code: `return await tools.${name}(${JSON.stringify(args)})` }) : fauxToolCall(name, args),
    { stopReason: "toolUse" },
  );
  const turn = async (text: string) => {
    const done = new Promise<void>((resolve) => (settled = resolve));
    await session.prompt(text);
    if (text !== "/swarm stop") await done;
    await session.waitForIdle();
  };
  return { cwd, faux, turn, call, session, warnings, widgets };
}

for (const only of [false, true]) {
  test(`${only ? "codemode-only print" : "direct TUI"}: the coordinator can use the workspace before the first worker, but not finish`, async (t) => {
    const { cwd, faux, turn, call, session, warnings } = await fixture(t, only, !only);
    faux.setResponses([
      fauxAssistantMessage("Which file?"), fauxAssistantMessage("Understood."),
      call("swarm", { action: "add", name: "monitor" }), call("swarm", { action: "status" }),
      call("write", { path: "proof", content: "solo" }), call("read", { path: "spec.md" }),
      call("bash", { command: "touch solo" }),
      call("swarm", { action: "finish", summary: "solo" }),
      fauxAssistantMessage("Finished."), call("write", { path: "normal", content: "ok" }), fauxAssistantMessage("OK"),
    ]);
    await writeFile(join(cwd, "spec.md"), "SPEC TEXT");
    await turn("/swarm create proof");
    assert.equal(session.messages.filter((m) => m.role === "assistant").length, 1);
    assert.equal(warnings.length, 1);
    await session.reload();
    await turn("proof");
    await turn("Proceed");
    const results = session.messages.filter((m) => m.role === "toolResult");
    assert.equal(results.length, 6);
    assert.match(JSON.stringify(results[1].content), /@coordinator/);
    assert.match(JSON.stringify(results[3].content), /SPEC TEXT/);
    assert.match(JSON.stringify(results[5].content), /Assign a worker first/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /no worker/i);
    await turn("/swarm stop");
    await turn("Ordinary request");
    const files = await readdir(cwd);
    for (const name of ["proof", "solo", "normal"]) assert.ok(files.includes(name), name);
  });
}

test("a worker from the previous task retains workspace access while a new /swarm awaits assignment", async (t) => {
  const { cwd, faux, turn, call } = await fixture(t, true, true);
  let release!: () => void, written!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  const attempted = new Promise<void>((resolve) => (written = resolve));
  let workerCalls = 0;
  const coordinator = [
    call("swarm", { action: "add", name: "dev", brief: "write proof" }),
    fauxAssistantMessage("Assigned."),
    fauxAssistantMessage("Pending assignment."),
  ];
  faux.setResponses(Array.from({ length: 6 }, () => async ({ messages }) => {
    if (!getCurrentTools(messages).some((tool) => tool.name === "swarm_wait")) return coordinator.shift()!;
    if (workerCalls++ === 0) {
      await pending;
      return fauxAssistantMessage(fauxToolCall("write", { path: "proof", content: "worker" }), { stopReason: "toolUse" });
    }
    written();
    return fauxAssistantMessage(" ");
  }));
  await turn("/swarm first task");
  await turn("/swarm another task");
  release();
  await attempted;
  const files = await readdir(cwd);
  assert.ok(files.includes("proof"));
});

test("a busy worker asks for few frames", async (t) => {
  const { faux, turn, call, widgets } = await fixture(t, false, true);
  let frames = 0;
  let calls = 0;
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  const coordinator = [call("swarm", { action: "add", name: "dev", brief: "work" }), fauxAssistantMessage("Assigned.")];
  faux.setResponses(Array.from({ length: 50 }, () => ({ messages }) => {
    if (!getCurrentTools(messages).some((tool) => tool.name === "swarm_wait")) return coordinator.shift() ?? fauxAssistantMessage("OK");
    if (calls === 0) {
      const widget = widgets.findLast((item) => typeof item === "function") as (tui: unknown, theme: unknown) => void;
      widget({ requestRender: () => frames++ }, {});
    }
    if (calls++ < 40) return fauxAssistantMessage(fauxToolCall("read_board", {}), { stopReason: "toolUse" });
    finished();
    return fauxAssistantMessage("Done");
  }));
  const start = Date.now();
  await turn("/swarm task");
  await done;
  await new Promise((resolve) => setTimeout(resolve, 300));
  // 40 tool calls are 160 events. The tray adds a frame each second.
  assert.ok(calls > 40);
  assert.ok(frames > 0 && frames <= (Date.now() - start) / 200 + (Date.now() - start) / 1000 + 1, `${frames} frames`);
  await turn("/swarm stop");
});
