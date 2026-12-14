import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { createCodingTools, initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { mentions, type BoardEvent } from "../board.ts";
import { Swarm } from "../swarm.ts";
import { BoardView, tray } from "../ui.ts";

function fixture(t: TestContext, replies: (ToolCall | string | Error)[] = []) {
  const saved: BoardEvent[] = [];
  let assistantMessage: AssistantMessage;
  const calls: Context[] = [];
  const model = { provider: "mock", id: "one", api: "openai-completions" } as const;
  const pi = {
    getActiveTools: () => ["read", "write", "bash"],
    appendEntry: (_: string, event: BoardEvent) => saved.push(event),
    appendUsage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    model,
    mode: "print",
    hasUI: false,
    cwd: process.cwd(),
    scopedModels: [],
    isIdle: () => true,
    ui: { notify() {} },
    sessionManager: { getBranch: () => saved.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })) },
    modelRegistry: {
      getAvailable: () => [model, { ...model, id: "two" }],
      streamSimple(_: unknown, context: Context) {
        calls.push(context);
        const next = replies.shift() ?? call("swarm_wait");
        if (next instanceof Error) throw next;
        const msg: AssistantMessage = {
          ...model,
          role: "assistant",
          model: "one",
          timestamp: Date.now(),
          content: [typeof next === "string" ? { type: "text", text: next } : next],
          stopReason: typeof next === "string" ? "stop" : "toolUse",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        assistantMessage = msg;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: msg.stopReason === "stop" ? "stop" : "toolUse", message: msg });
        return stream;
      },
    },
  } as unknown as ExtensionContext;
  const s = new Swarm(pi, ctx);
  const tools = createCodingTools(ctx.cwd);
  const nested: ToolCall[] = [];
  s.toolContext = {
    cwd: ctx.cwd,
    tools,
    async executeTool(name, args, options) {
      const toolCall = call(name, args ?? {});
      nested.push(toolCall);
      return runToolCall(toolCall, {
        ...options,
        assistantMessage,
        context: { messages: [], tools },
        tools,
        beforeToolCall: async () => name === "edit" ? { block: true, reason: "Denied by Pi policy" } : undefined,
      });
    },
  };
  t.after(() => s.stop());
  s.start("Investigate 中文 🐝");
  return { s, calls, nested };
}

function call(name: string, args = {}): ToolCall {
  return { name, id: crypto.randomUUID(), type: "toolCall", arguments: args };
}

test("numbered group wakes once each; killed names stay retired", async (t) => {
  const { s, calls } = fixture(t);
  await s.manage({ action: "add", name: "fix", count: 2, brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  assert.equal(calls.length, 2);
  assert.equal(s.agents.has("monitor"), false);
  assert.deepEqual(
    s.agents.get("fix-1")?.state.tools.map((t) => t.name),
    ["read_board", "post_to_board", "swarm_wait", "ask_user", "read"],
  );
  assert.deepEqual(mentions("don't @fix @fix-1 `@monitor` '@name' test@example.org we're @fix"), ["fix", "fix-1"]);
  assert.throws(() => s.post("coordinator", "@name"), /placeholder/);
  assert.match(s.post("coordinator", "@fix @fix-1 @nobody"), /Unknown/);
  await s.waitForWorkers();
  assert.equal(calls.length, 4);
  await s.manage({ action: "kill", name: "fix-1" });
  assert.match(s.post("coordinator", "@all @fix-1"), /killed/);
  await s.waitForWorkers();
  assert.equal(calls.length, 5);
  await assert.rejects(s.manage({ action: "add", name: "fix-1", brief: "again" }), /cannot be reused/);
});

test("UTF-8 pages and latest never skip an unread mention", async (t) => {
  const { s } = fixture(t);
  await s.manage({ action: "add", name: "docs", brief: "inspect" });
  await s.waitForWorkers();
  const m = s.member("docs");
  const b = s.board;
  b.read(m);
  b.post("coordinator", `@docs ${"蜂".repeat(3000)}`);
  b.post("coordinator", `last ${"蜂".repeat(3000)}`);
  const tail = b.read(m, 0, 20, true);
  assert.match(tail, /last/);
  assert.match(tail, /Unread mention #3/);
  assert.equal(m.cursor, 2);
  assert.match(b.read(m), /after=3/);
  assert.equal(m.cursor, 3);
  assert.match(b.read(m), /last/);
  assert.equal(b.read(m), "No new posts.");
});

test("worker post wakes verifier, private reply stays off board; restore spends nothing", async (t) => {
  const { s, calls } = fixture(t, [
    call("swarm_wait"),
    call("post_to_board", { message: "@verifier ready", status: "review" }),
  ]);
  await s.manage({ action: "add", name: "verifier", brief: "review" });
  await s.waitForWorkers();
  await s.manage({ action: "add", name: "parser", brief: "parse" });
  await s.waitForWorkers();
  assert.equal(s.member("parser").stage, "review");
  assert.equal(calls.length, 4);
  const count = s.board.posts.length;
  s.wake(s.member("parser"), { private: true, text: "private note" });
  await s.waitForWorkers();
  assert.equal(s.board.posts.length, count);
  const restored = new Swarm(s.pi, s.ctx);
  t.after(() => restored.stop());
  restored.restore();
  assert.deepEqual(restored.board.posts, s.board.posts);
  assert.deepEqual(restored.board.history, s.board.history);
  restored.checkStall(Date.now() + 200000);
  assert.equal(calls.length, 5);
  await restored.manage({ action: "model", name: "parser", model: "two" });
  await restored.waitForWorkers();
  assert.equal(restored.member("parser").model, "mock/two");
  assert.match(JSON.stringify(calls.at(-1)), /private note/);
  await restored.manage({ action: "add", name: "copy", brief: "fork", fork: "parser" });
  await restored.waitForWorkers();
  assert.match(JSON.stringify(calls.at(-1)), /private note/);
});

test("queued private and board wakeups stay separate; questions block until answered", async (t) => {
  const { s } = fixture(t, [
    call("ask_user", { question: "which file?" }),
    call("swarm_wait"),
    "private answer",
    "public answer",
  ]);
  Object.assign(s.ctx, { mode: "tui" });
  const pending = new Promise<void>((resolve) => {
    s.changed = () => {
      if (s.pending.length) resolve();
    };
  });
  await s.manage({ action: "add", name: "docs", brief: "check docs" });
  await Promise.race([pending, s.waitForWorkers()]);
  assert.equal(s.pending[0].text, "which file?");
  await assert.rejects(s.manage({ action: "finish", summary: "early" }), /still working/);
  s.wake(s.member("docs"), { private: true, text: "private note" });
  s.post("coordinator", "@docs report progress");
  s.pending[0].answer("README.md");
  await s.waitForWorkers();
  assert.match(s.board.posts.at(-1)!.body, /public answer/);
  assert.doesNotMatch(JSON.stringify(s.board.posts), /private/);
  assert.match(JSON.stringify(s.board.history.get("docs")), /private answer/);
});

test("workspace reads work but cannot traverse outside the worker directory", async (t) => {
  const { s } = fixture(t, [call("read", { path: "package.json" }), call("read", { path: "@../" })]);
  await s.manage({ action: "add", name: "docs", brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  const results = s.board.history.get("docs")!.filter((m) => m.role === "toolResult");
  assert.match(JSON.stringify(results[0].content), /pi-swarm-board/);
  assert.match(JSON.stringify(results[1].content), /Outside worker workspace/);
});

test("paused workers don't retry, monitor wakes once on a stall", async (t) => {
  const { s, calls } = fixture(t, [new Error("quota")]);
  await s.manage({ action: "add", name: "check", brief: "inspect" });
  await s.waitForWorkers();
  assert.equal(s.member("check").state, "paused");
  assert.match(s.reports[0], /quota/);
  assert.equal(calls.length, 1);
  s.post("coordinator", "@check resume");
  await s.waitForWorkers();
  assert.equal(s.member("check").state, "waiting");
  s.checkStall(Date.now() + 200000);
  await s.waitForWorkers();
  s.checkStall(Date.now() + 400000);
  assert.equal(calls.length, 3);
  assert.ok(s.agents.has("monitor"));
  await s.manage({ action: "finish", summary: "completed" });
  assert.equal(s.active, true);
  s.post("coordinator", "Nothing else to do yet.");
  s.checkStall(Date.now() + 600000);
  await s.waitForWorkers();
  assert.equal(calls.length, 3);
  s.post("coordinator", "@check follow up");
  await s.waitForWorkers();
  assert.equal(calls.length, 4);
  s.checkStall(Date.now() + 200000);
  await s.waitForWorkers();
  assert.equal(calls.length, 5);
});

test("workers use Pi's hooks without Swarm prompts in TUI and headless mode", async (t) => {
  for (const mode of ["tui", "print"]) {
    const { s, nested } = fixture(t, [
      call("bash", { command: "printf allowed" }),
      call("edit", { path: "denied.txt", edits: [{ oldText: "a", newText: "b" }] }),
    ]);
    Object.assign(s.ctx, { mode });
    await s.manage({ action: "add", name: "worker", brief: "inspect" });
    await s.waitForWorkers();
    assert.equal(s.pending.length, 0);
    assert.deepEqual(nested.map((c) => c.name), ["bash", "edit"]);
    const results = s.board.history.get("worker")!.filter((m) => m.role === "toolResult");
    assert.equal(results[0].isError, false);
    assert.match(JSON.stringify(results[0].content), /allowed/);
    assert.equal(results[1].isError, true);
    assert.match(JSON.stringify(results[1].content), /Denied by Pi policy/);
  }
});

test("isolated workers give Pi the real paths and shell directory", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi swarm's copy-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { s, nested } = fixture(t, [
    call("swarm_wait"),
    call("write", { path: "out.txt", content: "copy" }),
    call("bash", { command: "pwd" }),
    call("read", { path: "@out.txt" }),
  ]);
  await s.manage({ action: "add", name: "worker", brief: "inspect" });
  await s.waitForWorkers();
  const worker = s.member("worker");
  worker.cwd = cwd;
  s.wake(worker, { text: "resume" });
  await s.waitForWorkers();
  assert.equal(nested[0].arguments.path, join(cwd, "out.txt"));
  assert.equal(nested[2].arguments.path, join(cwd, "out.txt"));
  assert.equal(await readFile(join(cwd, "out.txt"), "utf8"), "copy");
  const output = s.board.history.get("worker")!.find((m) => m.role === "toolResult" && m.toolName === "bash");
  assert.ok(output?.role === "toolResult" && JSON.stringify(output.content).includes(cwd));
});

test("board keyboard navigation, nested escape and terminal width", async (t) => {
  initTheme("dark", false);
  const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
  const { s } = fixture(t);
  await s.manage({ action: "add", name: "docs", brief: "inspect" });
  await s.waitForWorkers();
  s.board.post("docs", `**你好** 🐝\n\n${"line\n".repeat(30)}`);
  let h = 36,
    closed = false;
  const view = new BoardView(
    s,
    theme,
    () => h,
    () => {},
    () => {
      closed = true;
    },
  );
  t.after(() => view.dispose());
  for (const [w, rows] of [
    [120, 36],
    [77, 28],
    [51, 24],
    [32, 12],
  ]) {
    h = rows;
    const lines = view.render(w);
    assert.equal(lines.length, h);
    assert.ok([...lines, ...tray(s, theme, w, -1, false)].every((l) => visibleWidth(l) <= w));
    assert.equal(lines.join("\n").includes("Overview"), h >= 28);
  }
  h = 36;
  const render = () => view.render(120).join("\n");
  const press = (...keys: string[]) => {
    for (const key of keys) view.handleInput(key);
  };
  press("p", "z", "o");
  assert.match(render(), /Agent · @docs/);
  press("\x1b");
  assert.equal(view.filter, "docs");
  assert.equal(view.zoom, true);
  assert.doesNotMatch(render(), /Roster/);
  press("\x1b", "\x1b", "g", "\t", "]");
  assert.match(render(), /Message · #2/);
  press("G", "[", "\x1b", "\r");
  assert.equal(view.showMessage, false);
  press("\x1b[Z", "j", "\r");
  assert.equal(view.details, true);
  press("q");
  assert.ok(closed);
});
