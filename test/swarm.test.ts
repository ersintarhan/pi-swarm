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
import { createCodingTools, createReadOnlyTools, initTheme, type ExtensionAPI, type ExtensionContext, type Theme, type ThemeStyle } from "@earendil-works/pi-coding-agent";
import { colorToHex, getCapabilities, setCapabilities, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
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
    ["read_board", "post_to_board", "swarm_wait", "read"],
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

test("worker requests a coordinator decision on the board and keeps private replies off it", async (t) => {
  const { s, calls } = fixture(t, [
    call("post_to_board", { message: "@coordinator Decide which file owns the change", status: "blocked" }),
    call("swarm_wait"),
    "private answer",
    "public answer",
  ]);
  await s.manage({ action: "add", name: "docs", brief: "check docs" });
  await s.waitForWorkers();
  const worker = s.member("docs");
  assert.equal(worker.state, "waiting");
  assert.equal(worker.stage, "blocked");
  assert.match(s.reports.at(-1)!, /Decide which file/);
  assert.match(s.agents.get("docs")!.state.systemPrompt!, /post the blocker to @coordinator and then call swarm_wait/);
  assert.match(s.agents.get("docs")!.state.systemPrompt!, /user's language/);
  const count = calls.length;
  s.post("coordinator", "Unaddressed update");
  await s.waitForWorkers();
  assert.equal(calls.length, count);

  s.wake(worker, { private: true, text: "private note" });
  const earlyFinish = s.manage({ action: "finish", summary: "early" });
  s.post("coordinator", "@docs share the public outcome");
  await assert.rejects(earlyFinish, /still working/);
  assert.equal(s.board.completed, false);
  await s.waitForWorkers();
  assert.ok(s.reports.some((report) => report.includes("Workers have parked")));
  assert.equal(calls.length, count + 2);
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
  await s.manage({ action: "finish", summary: "completed again" });
  s.resume();
  s.checkStall(Date.now() + 800000);
  await s.waitForWorkers();
  assert.equal(calls.length, 6);
});

test("worker tools are the role allowlist intersected with Pi callable tools", async (t) => {
  const { s, calls, nested } = fixture(t, [call("swarm_wait"), call("swarm_wait"), "No unresolved stall."]);
  const ctx = s.toolContext!;
  const inspection = createReadOnlyTools(ctx.cwd);
  const writing = createCodingTools(ctx.cwd).filter((tool) => tool.name !== "read");
  const other = ["powershell", "mcp_browser", "invoke_subagent", "send_message", "load_skill", "manage_task", "swarm", "ask_user"];
  s.toolContext = { ...ctx, tools: [...inspection, ...writing, ...other.map((name) => ({ ...inspection[0], name }))] };
  const names = (name: string) => s.agents.get(name)?.state.tools.map((tool) => tool.name).sort();
  const boardTools = ["read_board", "post_to_board", "swarm_wait"];
  const inspectors = ["read", "ls", "find", "grep"];
  await s.manage({ action: "add", name: "tester", brief: "Run tests without editing" });
  await s.waitForWorkers();
  assert.deepEqual(names("tester"), [...boardTools, ...inspectors, "bash", "edit", "write"].sort());
  await s.manage({ action: "add", name: "reader", brief: "Inspect", readOnly: true });
  await s.waitForWorkers();
  assert.deepEqual(names("reader"), [...boardTools, ...inspectors].sort());

  const before = s.board.posts.length;
  s.checkStall(Date.now() + 200_000);
  await s.waitForWorkers();
  assert.deepEqual(names("monitor"), [...boardTools].sort());
  const prompt = s.agents.get("monitor")?.state.systemPrompt;
  assert.ok(prompt);
  assert.match(prompt, /relevant post #ids/);
  assert.match(prompt, /language of the swarm goal and board posts/);
  assert.doesNotMatch(prompt, /ask_user|Implement missing operations/);
  assert.ok(calls.at(-1)?.messages.some((m) => JSON.stringify(m.content).includes("relevant post #ids")));
  assert.equal(s.board.posts.length, before); // Plain monitor replies are not stall alerts.
  assert.deepEqual(nested, []);

  s.toolContext = { ...ctx, tools: [inspection[0]] };
  s.wake(s.member("tester"), { text: "Follow up" });
  await s.waitForWorkers();
  assert.deepEqual(names("tester"), [...boardTools, "read"].sort());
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
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, images: null });
  t.after(() => setCapabilities(capabilities));
  const theme = {
    fg: (_: string, s: string) => s,
    bold: (s: string) => s,
    style(s: string, { fg }: ThemeStyle) {
      if (s === "monitor" && typeof fg === "object") assert.equal(colorToHex(fg), "#f1a252");
      return s;
    },
  } as unknown as Theme;
  const { s } = fixture(t);
  await s.manage({ action: "add", name: "docs", brief: "inspect" });
  await s.waitForWorkers();
  for (const name of ["limiter", "monitor"]) s.board.update({ ...s.member("docs"), name });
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
    [22, 6],
    [8, 2],
  ]) {
    h = rows;
    const lines = view.render(w);
    assert.equal(lines.length, h);
    assert.ok([...lines, ...tray(s, theme, w, -1, false)].every((l) => visibleWidth(l) <= w));
    assert.doesNotMatch(lines.join("\n"), /^ *Message ·/m);
    if (w < 54) assert.doesNotMatch(lines.join("\n"), /Overview/);
    assert.match(lines.join("\n"), new RegExp(`^ *> #${s.board.posts.at(-1)!.id}`, "m"));
  }
  h = 36;
  const render = () => view.render(120).join("\n");
  assert.match(render(), /🐝 +Swarm board .*\[follow: on\]/);
  assert.match(render(), /🐝 coordinator +○ waiting[^\n]*\n +🐝 docs +○ waiting/);
  const press = (...keys: string[]) => {
    for (const key of keys) view.handleInput(key);
  };
  press("p", "z", "o");
  assert.match(render(), /main › docs/);
  press("\x1b");
  assert.equal(view.filter, "docs");
  assert.equal(view.zoom, true);
  assert.doesNotMatch(render(), /Roster/);
  press("\x1b", "\x1b", "g", "\r", "\t", "]");
  assert.match(render(), /Message · #2/);
  press("G", "[", "\x1b", "\r");
  assert.equal(view.showMessage, false);
  press("\x1b[Z", "j", "\r");
  assert.equal(view.details, true);
  assert.match(render(), /\n +inspect/);
  assert.match(render(), /^ *Posts ·/m);
  h = 10;
  press("G");
  assert.match(view.render(28).join("\n"), /^> 🐝 monitor /m);
  press("\t");
  assert.match(view.render(28).join("\n"), /^Posts ·/m);
  press("q");
  assert.ok(closed);
});


test("board can open Message without taking focus and resets on reopening", (t) => {
  initTheme("dark", false);
  const { s } = fixture(t);
  s.board.post("coordinator", "first message");
  s.board.post("coordinator", "latest message");
  let height = 28;
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const open = () => {
    const view = new BoardView(s, theme, () => height, () => {}, () => {}, undefined, true);
    t.after(() => view.dispose());
    return view;
  };
  const view = open();
  assert.equal(view.pane, "Posts");
  assert.match(view.render(100).join("\n"), /Message · #2/);
  view.handleInput("k");
  assert.match(view.render(100).join("\n"), /Message · #1/);
  view.handleInput("\r");
  assert.doesNotMatch(view.render(100).join("\n"), /Message ·/);
  view.handleInput("\r");
  assert.match(view.render(100).join("\n"), /Message · #1/);
  view.handleInput("\r");
  const reopened = open();
  assert.equal(reopened.pane, "Posts");
  assert.match(reopened.render(100).join("\n"), /Message · #2/);
  height = 10;
  assert.match(reopened.render(30).join("\n"), /Posts ·/);
  reopened.handleInput("\t");
  assert.match(reopened.render(30).join("\n"), /Message · #2/);
});

test("Kitty cards wrap by available width while the non-image roster stays single-column", (t) => {
  const caps = getCapabilities();
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  const leader = s.member("coordinator");
  for (const name of ["cache-auditor", "data-auditor", "monitor", "verifier", "work-auditor"])
    s.board.update({ ...leader, name, brief: `Inspect ${name}`, stage: name === "cache-auditor" ? "done" : "waiting" });
  for (let i = 1; i <= 5; i++) s.board.post("coordinator", `Post ${i}`);
  let images: typeof caps.images = "kitty";
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style(text: string, { fg, underline }: ThemeStyle) {
      if (text === "monitor" && s.board.members.size === 6) {
        assert.equal(underline, true);
        if (images === "kitty") {
          assert.ok(typeof fg === "object");
          assert.equal(colorToHex(fg), "#f1a252");
        } else assert.equal(fg, undefined);
      }
      return text;
    },
  } as unknown as Theme;
  const view = new BoardView(s, theme, () => 28, () => {}, () => {});
  t.after(() => view.dispose());
  view.handleInput("\t");
  for (let i = 0; i < 3; i++) view.handleInput("j");
  for (images of ["kitty", null] as const) {
    setCapabilities({ ...caps, images });
    const lines = view.render(120);
    assert.equal(lines.length, 28);
    assert.ok(lines.every((line) => visibleWidth(line) <= 120));
    assert.equal(lines.some((line) => line.includes("\x1b_G")), images === "kitty");
    const screen = lines.join("\n");
    assert.match(screen, /Overview · 1 of 4 tasks done[\s\S]*✓ done cache-auditor · Inspect cache-auditor[\s\S]*Roster · 6 members[\s\S]*Posts · 5 total[\s\S]*> #5/);
    const roster = screen.slice(screen.indexOf("Roster ·"), screen.indexOf("Posts ·"));
    if (images === "kitty") {
      assert.match(roster, /coordinator ♛.+cache-auditor.+data-auditor/);
      assert.match(roster, /> +monitor.+verifier.+work-auditor/);
      const names = ["coordinator ♛", "cache-auditor", "data-auditor", "monitor", "verifier", "work-auditor"];
      for (const [width, columns] of [[164, 6], [104, 3], [64, 2]]) {
        const rows = view.render(width);
        assert.ok(rows.every((line) => visibleWidth(line) <= width));
        const rosterHeader = rows.findIndex((line) => line.includes("Roster ·"));
        assert.notEqual(rosterHeader, -1);
        for (const [i, name] of names.entries())
          assert.ok(rows[rosterHeader + 1 + 3 * Math.floor(i / columns)].includes(name), `${name}: ${width} columns`);
      }
    } else {
      const rows = [...roster.matchAll(/🐝 (\S+) +○ waiting/g)].map((match) => match[1]);
      assert.deepEqual(rows, ["coordinator", "cache-auditor", "data-auditor", "monitor", "verifier", "work-auditor"]);
      assert.match(roster, /> 🐝 monitor/);
    }
  }
  view.handleInput("g");
  for (const name of ["cache-auditor", "data-auditor", "verifier", "work-auditor"]) s.board.members.delete(name);
  assert.doesNotMatch(view.render(120).join("\n"), /Overview/);
});

test("Roster arrows follow the last rendered grid, while j/k stay linear", (t) => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  for (const name of ["a", "b", "c", "d"]) s.board.update({ ...s.member("coordinator"), name });
  let picked = "";
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style(text: string, { underline }: ThemeStyle) {
      if (underline) picked = text.split(" ")[0];
      return text;
    },
  } as unknown as Theme;
  const view = new BoardView(s, theme, () => 28, () => {}, () => {});
  t.after(() => view.dispose());
  let width = 104;
  const assertSelection = (name: string) => {
    picked = "";
    view.render(width);
    assert.equal(picked, name);
  };
  const [up, down, right, left] = ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D"];
  const move = (key: string, name: string) => { view.handleInput(key); assertSelection(name); };
  view.handleInput("\t");
  assertSelection("coordinator");
  move(left, "coordinator");
  move(up, "coordinator");
  move(right, "a");
  move(right, "b");
  move(right, "b");
  move(down, "d");
  move(down, "d");
  move(up, "a");
  move("j", "b");
  move("j", "c");
  move("k", "b");
  width = 64;
  assertSelection("b");
  move(down, "d");
  width = 28;
  assertSelection("d");
  move(up, "c");
  move(right, "c");
  setCapabilities({ ...caps, images: null });
  width = 104;
  assertSelection("c");
  move(left, "c");
  move(up, "b");
  move(down, "c");
});

test("board wheel keeps pane focus and walks the list in either direction", (t) => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  for (const name of ["a", "b", "c", "d"]) s.board.update({ ...s.member("coordinator"), name });
  for (let i = 1; i <= 12; i++) s.board.post("coordinator", `Post ${i}`);
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  let width = 104;
  let height = 17;
  const view = new BoardView(s, theme, () => height, () => {}, () => {});
  t.after(() => view.dispose());
  const render = () => view.render(width);
  const paneRow = (pane: "Posts" | "Roster") => render().findIndex((line) => line.includes(`${pane} ·`));
  const wheel = (y: number, wheelDelta: number, type: TuiMouseEvent["type"] = "wheel") =>
    view.handleMouse({ type, button: "none", x: 10, y, screenX: 10, screenY: y,
      width, height, shift: false, alt: false, ctrl: false, wheelDelta });
  const rosterRow = paneRow("Roster");
  const postRow = paneRow("Posts");
  assert.equal(wheel(rosterRow, -1), undefined); // board itself not focused
  view.focused = true;
  assert.equal(wheel(rosterRow, 1, "click"), undefined);
  assert.equal(view.follow, true);
  assert.deepEqual(wheel(rosterRow, -5), { handled: true });
  assert.equal(view.pane, "Posts");
  assert.equal(view.follow, false);
  assert.match(render().join("\n"), /> #11\s/);
  wheel(rosterRow, 1);
  wheel(rosterRow, 1);
  assert.match(render().join("\n"), /> #12\s/);
  for (let i = 0; i < 12; i++) wheel(rosterRow, -1);
  assert.match(render().join("\n"), /> #1\s/);

  view.handleInput("\t");
  const pickedMember = (name: string) => assert.ok(render().some((line) => new RegExp(`> +${name} +`).test(line)));
  for (const name of ["a", "b", "c", "d", "d"]) {
    assert.deepEqual(wheel(postRow, 6), { handled: true });
    assert.equal(view.pane, "Roster");
    pickedMember(name);
  }
  wheel(postRow, -1);
  pickedMember("c");
  view.handleInput("\x1b[A"); // spatial up, not linear
  pickedMember("coordinator ♛");
  width = 28;
  height = 10;
  assert.equal(paneRow("Posts"), -1);
  wheel(0, 1);
  assert.ok(render().some((line) => line.startsWith("> 🐝 a ")));
  view.handleInput("o");
  assert.equal(wheel(0, 1), undefined);
  view.handleInput("\x1b");
  view.handleInput("\t");
  view.handleInput("\r");
  view.handleInput("\t");
  assert.equal(view.pane, "Message");
  assert.equal(wheel(0, -1), undefined);
});

test("only working bees flap, and a completed swarm has a green Done row", async (t) => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  const coordinator = s.member("coordinator");
  let now = 720;
  t.mock.method(Date, "now", () => now);
  const theme = {
    fg: (color: string, text: string) => color === "success" && text === "● " ? `\x1b[32m${text}\x1b[39m` : text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const view = new BoardView(s, theme, () => 25, () => {}, () => {});
  t.after(() => view.dispose());
  const sprites = () => view.render(120).filter((line) => line.includes("\x1b_G"));
  coordinator.state = "working";
  const first = sprites();
  assert.equal(first.length, 2);
  now += 200;
  assert.notDeepEqual(sprites(), first);
  s.board.post("coordinator", "Not an explicit finish", "done");
  assert.doesNotMatch(tray(s, theme, 120, -1, false).join(""), /\x1b\[32m●|\bDone\b/);
  await s.manage({ action: "finish", summary: "Verified" });
  const done = sprites();
  now += 200;
  assert.deepEqual(sprites(), done);
  assert.match(tray(s, theme, 120, -1, false).join(""), /\x1b\[32m● \x1b\[39mSwarm\(Investigate 中文 🐝\)  Done · 2 posts · alt\+s board · alt\+x dismiss/);
  assert.match(tray(s, theme, 36, -1, false).join(""), /Done.*alt\+s/);
  assert.deepEqual(tray(s, theme, 120, -1, true), []);
  const restored = new Swarm(s.pi, s.ctx);
  t.after(() => restored.stop());
  restored.restore();
  assert.equal(restored.board.completed, true);
  assert.equal(restored.active, true);
  restored.resume();
  assert.equal(restored.board.completed, false);
  restored.board.record({ type: "finish" });
  assert.equal(restored.active, false);
  assert.deepEqual(tray(restored, theme, 120, -1, false), []);
});
