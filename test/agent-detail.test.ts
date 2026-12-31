import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AgentDetail, trajectory } from "../agent-detail.ts";
import type { BoardEvent } from "../board.ts";
import { boardTools, Swarm } from "../swarm.ts";
import { BoardView } from "../ui.ts";

const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text,
  style: (text: string) => text } as unknown as Theme;
const up = "\x1b[A", down = "\x1b[B", pgUp = "\x1b[5~", pgDn = "\x1b[6~";
const home = "\x1b[1;5H", end = "\x1b[1;5F", toggle = "\x0f", esc = "\x1b";
const call = fauxToolCall("read", { path: "src/蜂.ts" });
const history: AgentMessage[] = [
  { role: "user", content: "Assigned input", timestamp: 1 },
  fauxAssistantMessage([
    { type: "thinking", thinking: "hidden reasoning", thinkingSignature: "hidden signature" },
    { type: "text", text: "I’ll check the file.", textSignature: "text signature" },
    call,
  ], { stopReason: "toolUse", timestamp: 2 }),
  { role: "toolResult", toolCallId: call.id, toolName: "read", isError: true, timestamp: 3,
    content: [{ type: "text", text: "Result preview\nread failed\r\n\x1b[8munderlying text" }], details: { secret: "internal details" } },
  fauxAssistantMessage("Visible conclusion", { timestamp: 4 }),
];

function fixture() {
  const saved: { timestamp: string; type: "custom"; customType: string; data: BoardEvent }[] = [];
  let now = 1_000;
  const pi = { appendEntry: (customType: string, data: BoardEvent) =>
    saved.push({ timestamp: new Date(now).toISOString(), type: "custom", customType, data }),
  } as unknown as ExtensionAPI;
  const ctx = { sessionManager: { getBranch: () => saved } } as unknown as ExtensionContext;
  const swarm = new Swarm(pi, ctx);
  swarm.board.record({ type: "start", title: "Test", goal: "Inspect code" });
  const member = { name: "audit", brief: "Inspect the assigned file.", model: "mock/one", level: "off",
    cwd: process.cwd(), stage: "waiting", activity: "", cursor: 0, started: now, state: "working" } as const;
  swarm.board.update({ ...member, name: "coordinator", state: "waiting" });
  swarm.board.update({ ...member });
  now += 4_000;
  swarm.board.record({ type: "history", name: member.name, messages: history });
  swarm.board.update({ ...member, state: "waiting" });
  now += 60_000;
  swarm.board.update({ ...member, cursor: 2, state: "waiting" });
  return swarm;
}

test("trajectory pairs results by call ID and excludes hidden reasoning, signatures and result details", () => {
  const steps = trajectory(history);
  assert.deepEqual(steps.map((s) => s.label), ["Input", "Assistant", "read", "Assistant"]);
  assert.equal(steps[2].result, "error");
  assert.match(steps[2].expanded, /Error\nResult preview\nread failed/);
  assert.doesNotMatch(JSON.stringify(steps), /reasoning|signature|internal details|\\u001b/);
});

test("member detail renders recorded metadata and uses AGY navigation and collapsible trajectory", () => {
  const swarm = fixture();
  const id = crypto.randomUUID();
  swarm.agents.set("audit", new Agent({
    sessionId: id, streamFn: () => { throw new Error("Test does not invoke a model"); },
    initialState: { tools: boardTools(() => swarm, "audit") },
  }));
  let back = false;
  const view = new AgentDetail(swarm, theme, "audit", () => {}, () => { back = true; }, () => {});
  const render = () => view.render(100, 28).join("\n");
  const press = (...keys: string[]) => { for (const key of keys) { view.handleInput(key); render(); } };
  assert.match(render(), /main › audit\n○ waiting · 4s · 4 steps/);
  assert.match(render(), new RegExp(`ID: ${id}`));
  assert.match(render(), /Prompt\n +Inspect the assigned file/);
  assert.match(render(), /Tools\n +read_board, post_to_board, swarm_wait, checkpoint *(?:\n|$)/);
  assert.match(render(), /Trajectory — audit \(4 steps\)/);
  assert.match(render(), /× read\(path: src\/蜂.ts\)/);
  assert.doesNotMatch(render(), /Result preview/);
  press(end, up, " ");
  assert.match(render(), /Result preview/);
  press(down, " ");
  assert.doesNotMatch(render(), /Result preview/);
  press(pgDn, " ");
  assert.match(render(), /\n +Visible conclusion/);
  press(pgUp, home);
  assert.match(render(), /\(1–/);
  for (const [w, h] of [[32, 12], [22, 7], [8, 2]]) {
    const frame = view.render(w, h);
    assert.ok(frame.length <= h && frame.every((line) => visibleWidth(line) <= w));
  }
  press(esc);
  assert.ok(back);
  swarm.agents.clear();
  assert.match(render(), /Loadout not recorded for this session/);
  assert.doesNotMatch(render(), /ID:/);
});

test("Ctrl+O opens mixed nodes, folds all, and preserves focus within viewport bounds", () => {
  const view = new AgentDetail(fixture(), theme, "audit", () => {}, () => {}, () => {});
  const render = (h = 34) => view.render(100, h).join("\n");
  const press = (key: string, h?: number) => { view.handleInput(key); return render(h); };
  render();
  press(end);
  let screen = press(" ");
  assert.match(screen, /› ▾ Assistant · Visible conclusion\n +Visible conclusion/);
  assert.doesNotMatch(screen, /Result preview/);
  // Collapse after mixed -> all, while focused on a child of the last node.
  screen = press(toggle);
  assert.match(screen, /› ▾ Assistant · Visible conclusion\n +Visible conclusion/);
  assert.match(screen, /Result preview/);
  assert.match(screen, /▾ Input · Assigned input\n +Assigned input/);
  screen = press(down, 9);
  assert.match(screen, /› +Visible conclusion/);
  screen = press(toggle, 9);
  assert.match(screen, /› ▸ Assistant · Visible conclusion/);
  assert.doesNotMatch(screen, /\n +Visible conclusion/);
  const range = (text: string) => text.match(/\((\d+)–(\d+) of (\d+) lines\)/)?.slice(1).map(Number) ?? [];
  const [start, endLine, total] = range(screen);
  assert.ok(start > 1 && start <= endLine && endLine === total);
  assert.match(press(home, 9), /\(1–/);
  assert.match(press(toggle, 9), /\(1–/);
  assert.match(press(end), /› +Visible conclusion/);
});

test("BoardView opens the same detail from Roster and from an initial selection", (t) => {
  initTheme("dark", false);
  const swarm = fixture();
  let closed = false;
  const view = new BoardView(swarm, theme, () => 28, () => {}, () => { closed = true; }, "audit");
  t.after(() => view.dispose());
  const render = () => view.render(100).join("\n");
  assert.match(render(), /main › audit/);
  assert.match(render(), /Trajectory — audit/);
  view.handleInput("n");
  view.handleInput("\r");
  assert.equal(closed, false);
  assert.match(render(), /main › audit/);
  view.handleInput(esc);
  view.handleInput("\t");
  view.handleInput("j");
  view.handleInput("o");
  assert.match(render(), /main › audit/);
  view.handleInput(esc);
  assert.match(render(), /Roster/);
  assert.doesNotMatch(render(), /Trajectory — audit/);
  view.handleInput("q");
  assert.equal(closed, true);
});

test("a frame looks at new messages only, and starts over for another swarm", () => {
  const swarm = fixture();
  let branches = 0;
  const { getBranch } = swarm.ctx.sessionManager;
  swarm.ctx.sessionManager.getBranch = (...args) => { branches++; return getBranch(...args); };
  const reads = new Map<string, number>();
  const add = (name: string, text: string) => {
    const message = fauxAssistantMessage(text);
    const { content } = message;
    Object.defineProperty(message, "content", { get() { reads.set(name, (reads.get(name) ?? 0) + 1); return content; } });
    swarm.board.apply({ type: "history", name: "audit", messages: [message] });
  };
  const view = new AgentDetail(swarm, theme, "audit", () => {}, () => {}, () => {});
  const render = () => view.render(100, 40).join("\n");
  add("first", "FIRST");
  for (let i = 0; i < 5; i++) assert.match(render(), /FIRST/);
  assert.equal(reads.get("first"), 1);
  assert.equal(branches, 1);

  // A call shown without a result gets it later.
  const late = fauxToolCall("bash", { command: "make" });
  swarm.board.apply({ type: "history", name: "audit", messages: [fauxAssistantMessage([late], { stopReason: "toolUse" })] });
  assert.match(render(), /○ bash\(command: make\)/);
  swarm.board.apply({ type: "history", name: "audit", messages: [
    { role: "toolResult", toolCallId: late.id, toolName: "bash", isError: false, timestamp: 9, content: [{ type: "text", text: "BUILT" }] },
  ] });
  assert.match(render(), /● bash\(command: make\)/);
  view.handleInput(end);
  view.handleInput(" ");
  assert.match(render(), /BUILT/);

  // Messages that leave memory after they were seen stay in view.
  swarm.board.release("audit", swarm.board.count("audit"));
  add("second", "SECOND");
  assert.match(render(), /FIRST[^]*make[^]*SECOND/);
  assert.equal(reads.get("first"), 1);

  swarm.board.apply({ type: "start", id: "next", title: "Next", goal: "Next" });
  assert.doesNotMatch(render(), /FIRST|SECOND/);
});

test("long texts are shortened in a collapsed step and complete in an open one", () => {
  const swarm = fixture();
  const text = `START ${"x ".repeat(5000)}FINISH`;
  swarm.board.apply({ type: "history", name: "audit", messages: [fauxAssistantMessage(text)] });
  const view = new AgentDetail(swarm, theme, "audit", () => {}, () => {}, () => {});
  const render = () => view.render(100, 40).join("\n");
  assert.match(render(), /START/);
  assert.doesNotMatch(render(), /FINISH/);
  view.handleInput(end);
  view.handleInput(" ");
  render();
  view.handleInput(end);
  assert.match(render(), /FINISH/);
});

test("the header tells what a working member does and since when", () => {
  const swarm = fixture();
  const colors: string[] = [];
  const colored = { ...theme, fg: (color: string, text: string) => { colors.push(`${color}:${text}`); return text; } } as unknown as Theme;
  const view = new AgentDetail(swarm, colored, "audit", () => {}, () => {}, () => {});
  const member = swarm.board.members.get("audit")!;
  swarm.since.set("audit", Date.now() - 45_000);
  assert.match(view.render(100, 28)[1], /○ waiting · 4s/);
  Object.assign(member, { state: "working", activity: "Thinking" });
  assert.match(view.render(100, 28)[1], /● running · Thinking 45s · /);
  assert.ok(!colors.some((entry) => entry.startsWith("warning:Thinking")));
  member.activity = "bash";
  swarm.since.set("audit", Date.now() - 31 * 60_000);
  assert.match(view.render(100, 28)[1], /● running · bash 31m0s · /);
  assert.ok(colors.includes("warning:bash 31m0s"));
});
