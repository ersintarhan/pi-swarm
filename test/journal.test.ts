import assert from "node:assert/strict";
import { chmod, cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BoardEvent } from "../board.ts";
import { missing } from "../journal.ts";
import { Swarm } from "../swarm.ts";

const usage = { input: 3, output: 2, cacheRead: 0.5, cacheWrite: 1, totalTokens: 6.5, cost: { input: 0.25, output: 0.5, cacheRead: 0, cacheWrite: 0.125, total: 0.875 } };
const answer = (content: AssistantMessage["content"], stopReason: "stop" | "toolUse"): AssistantMessage =>
  ({ role: "assistant", provider: "mock", model: "one", api: "openai-completions", timestamp: 1, content, stopReason, usage });

async function folder(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-swarm-journal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = SessionManager.create(root, join(root, "sessions"));
  // Pi writes the file with the first answer.
  manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
  manager.appendMessage(answer([{ type: "text", text: "hello" }], "stop"));
  return { root, manager };
}

/** Each worker request first reads the board `calls` times, then ends with a reply. */
function swarm(t: TestContext, manager: SessionManager, calls = 0) {
  const model = { provider: "mock", id: "one", api: "openai-completions", contextWindow: 1_000_000 };
  const notes: string[] = [];
  const requests: string[] = [];
  let left = calls;
  const ctx = {
    model, mode: "print", hasUI: false, cwd: process.cwd(), scopedModels: [], isProjectTrusted: () => false,
    ui: { notify: (text: string) => notes.push(text) }, sessionManager: manager,
    modelRegistry: {
      getAvailable: () => [model],
      streamSimple(_: unknown, context: Context) {
        requests.push(JSON.stringify(context.messages));
        const call: ToolCall = { type: "toolCall", id: crypto.randomUUID(), name: "read_board", arguments: {} };
        const message = left-- > 0 ? answer([call], "toolUse") : answer([{ type: "text", text: "SECRET-REPLY" }], "stop");
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
        return stream;
      },
    },
  } as unknown as ExtensionContext;
  const s = new Swarm({
    appendEntry: (type: string, data: unknown) => manager.appendCustomEntry(type, data),
    appendUsage: (record: Parameters<ExtensionAPI["appendUsage"]>[0]) => manager.appendUsage(record.kind, record.provider, record.model, record.usage, record.note),
    getSettings: () => ({}),
  } as unknown as ExtensionAPI, ctx);
  t.after(() => s.stop());
  return { s, notes, requests };
}

const events = (manager: SessionManager) => manager.getEntries().flatMap((entry) =>
  entry.type === "custom" && entry.customType === "pi-swarm-v1" ? [entry.data as BoardEvent] : []);
const reopen = (manager: SessionManager) => SessionManager.open(manager.getSessionFile()!);
/** As a restart sees it: JSON leaves out undefined fields. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const note = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });

async function worked(t: TestContext, calls = 0) {
  const { root, manager } = await folder(t);
  const made = swarm(t, manager, calls);
  made.s.start("goal");
  await made.s.manage({ action: "add", name: "dev", brief: "work" });
  await made.s.waitForWorkers();
  return { root, manager, ...made };
}

test("conversations live beside the session, which gets few entries and exact usage", async (t) => {
  const { root, manager, s } = await worked(t, 60);
  const history = s.board.history.get("dev")!;
  assert.equal(history.length, 122);
  const saved = events(manager);
  assert.ok(!saved.some((event) => event.type === "history"));
  assert.equal(saved.filter((event) => event.type === "log").length, 4); // The first message, two batches, the rest.
  assert.ok(saved.filter((event) => event.type === "member" && event.member.name === "dev").length <= 4);
  const totals = manager.getEntries().flatMap((entry) => entry.type === "usage" ? [entry.usage] : []);
  assert.equal(totals.length, 4);
  assert.equal(totals.reduce((sum, item) => sum + item.cost.total, 0), 61 * 0.875);
  assert.equal(totals.reduce((sum, item) => sum + item.totalTokens, 0), 61 * 6.5);

  const dir = join(root, "sessions", "swarm", manager.getSessionId(), s.board.id!, "workers");
  const [file] = (await readdir(dir)).filter((name) => name.startsWith("dev-"));
  assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  assert.match(await readFile(join(dir, file), "utf8"), /SECRET-REPLY/);

  const again = swarm(t, reopen(manager));
  again.s.restore();
  assert.deepEqual(plain(again.s.board.history.get("dev")), plain(history));
  assert.equal(again.s.member("dev").cursor, s.member("dev").cursor);
  assert.deepEqual(again.notes, []);
});

test("messages written before a crash are picked up, and recorded once the worker goes on", async (t) => {
  const { manager, s } = await worked(t);
  // Neither flushed nor stopped, and the last line is cut off.
  s.board.record({ type: "history", name: "dev", messages: [note("one"), note("two")] });
  const last = events(manager).findLast((event) => event.type === "log" && event.name === "dev") as BoardEvent & { type: "log" };
  await writeFile(join(last.segment.root, last.segment.file), '{"role":"user","con', { flag: "a" });

  const second = swarm(t, reopen(manager));
  const count = events(manager).length;
  second.s.restore();
  assert.equal(events(reopen(manager)).length, count, "opening a session doesn't change it");
  assert.deepEqual(plain(second.s.board.history.get("dev")), plain(s.board.history.get("dev")));
  second.s.wake(second.s.member("dev"), { text: "more" });
  await second.s.waitForWorkers();
  assert.match(second.requests[0], /two/);

  const third = swarm(t, reopen(manager));
  third.s.restore();
  assert.deepEqual(plain(third.s.board.history.get("dev")), plain(second.s.board.history.get("dev")));
});

test("another branch of the session tree doesn't see later messages", async (t) => {
  const { manager, s } = await worked(t);
  const leaf = manager.getLeafId()!;
  const before = [...s.board.history.get("dev")!];
  s.wake(s.member("dev"), { text: "LATER" });
  await s.waitForWorkers();
  const full = manager.getLeafId()!;
  manager.branch(leaf);
  const early = swarm(t, manager);
  early.s.restore();
  assert.deepEqual(plain(early.s.board.history.get("dev")), plain(before));
  early.s.wake(early.s.member("dev"), { text: "OTHER" });
  await early.s.waitForWorkers();
  assert.doesNotMatch(early.requests[0], /LATER/);

  manager.branch(full);
  const late = swarm(t, manager);
  late.s.restore();
  assert.match(JSON.stringify(late.s.board.history.get("dev")), /LATER/);
  assert.doesNotMatch(JSON.stringify(late.s.board.history.get("dev")), /OTHER/);
});

test("a copied folder works, and so does a fork into another one", async (t) => {
  const { root, manager, s } = await worked(t);
  const history = [...s.board.history.get("dev")!];
  const forked = SessionManager.forkFrom(manager.getSessionFile()!, root, join(root, "other"));
  // Written by the first session after the fork.
  s.wake(s.member("dev"), { text: "LATER" });
  await s.waitForWorkers();
  const fork = swarm(t, forked);
  fork.s.restore();
  assert.deepEqual(plain(fork.s.board.history.get("dev")), plain(history));

  await cp(join(root, "sessions"), join(root, "copy"), { recursive: true });
  await rm(join(root, "sessions"), { recursive: true });
  const copy = swarm(t, SessionManager.open(join(root, "copy", basename(manager.getSessionFile()!))));
  copy.s.restore();
  assert.deepEqual(plain(copy.s.board.history.get("dev")), plain(s.board.history.get("dev")));
});

test("without the files a worker goes on and learns that something is missing", async (t) => {
  const { root, manager, s } = await worked(t, 5);
  s.board.record({ type: "compact", name: "dev", compaction: { summary: "SUMMARY", from: 4, at: 12, time: 1 } });
  await rm(join(root, "sessions", "swarm"), { recursive: true });
  const again = swarm(t, reopen(manager));
  again.s.restore();
  assert.equal(again.s.board.count("dev"), 12);
  assert.deepEqual(again.s.earlier("dev"), [missing, missing]); // One for each stored part.
  assert.equal(again.s.board.context("dev").filter((message) => message === missing).length, 1);
  assert.match(again.notes.join(), /conversations are missing/);
  again.s.wake(again.s.member("dev"), { text: "more" });
  await again.s.waitForWorkers();
  assert.match(again.requests[0], /SUMMARY.*earlier part of this conversation is missing.*more/);
});

test("a folder that can't be used keeps conversations in the session", async (t) => {
  const { root, manager } = await folder(t);
  const { s, notes } = swarm(t, manager);
  s.start("goal");
  await chmod(join(root, "sessions", "swarm"), 0o755);
  await s.manage({ action: "add", name: "dev", brief: "work" });
  await s.waitForWorkers();
  assert.ok(events(manager).some((event) => event.type === "history"));
  assert.equal(notes.filter((text) => /can't be written/.test(text)).length, 1);
  const again = swarm(t, reopen(manager));
  again.s.restore();
  assert.deepEqual(plain(again.s.board.history.get("dev")), plain(s.board.history.get("dev")));
});

test("compacted messages leave memory but stay readable, also after a restart", async (t) => {
  const { manager, s } = await worked(t, 5);
  const whole = [...s.board.history.get("dev")!];
  assert.equal(whole.length, 12);
  const compact = (swarm: Swarm, summary: string, from: number) => {
    swarm.board.record({ type: "compact", name: "dev", compaction: { summary, from, at: swarm.board.count("dev"), time: 1 } });
    swarm["release"]("dev");
  };
  compact(s, "FIRST", 5);
  assert.equal(s.board.history.get("dev")!.length, 7);
  assert.deepEqual(plain(s.conversation("dev")), plain(whole));
  assert.deepEqual(plain(s.board.context("dev").slice(1)), plain(whole.slice(5)));

  const second = swarm(t, reopen(manager));
  second.s.restore();
  assert.equal(second.s.board.history.get("dev")!.length, 7);
  assert.deepEqual(plain(second.s.board.context("dev")), plain(s.board.context("dev")));
  second.s.wake(second.s.member("dev"), { text: "more" });
  await second.s.waitForWorkers();
  assert.match(second.requests[0], /FIRST/);
  compact(second.s, "SECOND", 12);
  assert.equal(second.s.board.count("dev"), 14);
  assert.match(JSON.stringify(second.s.board.context("dev")), /SECOND.*more/);

  const third = swarm(t, reopen(manager));
  third.s.restore();
  assert.equal(third.s.board.history.get("dev")!.length, 2);
  assert.deepEqual(plain(third.s.conversation("dev")), plain(second.s.conversation("dev")));
  assert.deepEqual(plain(third.s.conversation("dev").slice(0, 12)), plain(whole));

  await third.s.manage({ action: "kill", name: "dev" });
  assert.equal(third.s.board.history.get("dev")!.length, 0);
  assert.equal(third.s.conversation("dev").length, 14);
  const fourth = swarm(t, reopen(manager));
  fourth.s.restore();
  assert.equal(fourth.s.board.history.get("dev")?.length ?? 0, 0);
  assert.equal(fourth.s.conversation("dev").length, 14);
});

test("a conversation that is partly in the session stays in memory", async (t) => {
  const { manager } = await folder(t);
  const add = (event: BoardEvent) => manager.appendCustomEntry("pi-swarm-v1", event);
  const first = swarm(t, manager);
  first.s.start("goal");
  add({ type: "member", member: { ...first.s.member("coordinator"), name: "dev", brief: "work" } });
  add({ type: "history", name: "dev", messages: [note("OLD-1"), note("OLD-2")] }); // From an older version.
  const { s, requests } = swarm(t, reopen(manager));
  s.restore();
  s.wake(s.member("dev"), { text: "more" });
  await s.waitForWorkers();
  assert.match(requests[0], /OLD-1.*OLD-2.*more/);
  s.board.record({ type: "compact", name: "dev", compaction: { summary: "SUMMARY", from: 2, at: 4, time: 1 } });
  s["release"]("dev");
  assert.equal(s.board.history.get("dev")!.length, 4);
  assert.doesNotMatch(JSON.stringify(s.board.context("dev")), /OLD/);
  const again = swarm(t, SessionManager.open(s.ctx.sessionManager.getSessionFile()!));
  again.s.restore();
  assert.deepEqual(plain(again.s.conversation("dev")), plain(s.conversation("dev")));
});

test("overview changes in quick succession are written together, and the last one always", async (t) => {
  const { root, s } = await worked(t);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const path = join(s.overviewDir!, "view.json");
  assert.ok(path.startsWith(root));
  const seq = async () => JSON.parse(await readFile(path, "utf8")).as_of_seq;
  const first = await seq();
  for (let i = 0; i < 20; i++) s.board.post("dev", `post ${i}`, "working");
  assert.equal(await seq(), first + 1);
  assert.equal(s.overview().view.as_of_seq, first + 20);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(await seq(), first + 20);

  const { mtimeMs } = await stat(path);
  await new Promise((resolve) => setTimeout(resolve, 600));
  s["refreshOverview"](); // Nothing new.
  assert.equal((await stat(path)).mtimeMs, mtimeMs);

  s.board.post("dev", "one", "working");
  s.board.post("dev", "last", "done");
  s.stop();
  assert.equal(await seq(), first + 22);
});

test("a member's feed grows with the board and starts over with a new swarm", async (t) => {
  const { s: { board } } = await worked(t);
  const bodies = () => board.feed("dev").map((post) => post.body);
  const before = bodies().length;
  board.post("dev", "mine", "working");
  board.post("coordinator", "nobody", "working");
  board.post("coordinator", "for @dev", "working");
  assert.deepEqual(bodies().slice(before), ["mine", "for @dev"]);
  assert.equal(board.posted.get("dev"), board.posts.findLast((post) => post.author === "dev")!.time);
  board.apply({ type: "start", id: "next", title: "Next", goal: "Next" });
  assert.deepEqual(bodies(), []);
  assert.equal(board.posted.size, 0);
});

test("a member's activity goes back to thinking after its tool, with a new start time", async (t) => {
  const { manager } = await folder(t);
  const { s } = swarm(t, manager, 3);
  const seen: string[] = [];
  s.changed = () => {
    const activity = s.board.members.get("dev")?.activity;
    if (!activity || activity === seen.at(-1)) return;
    seen.push(activity);
    assert.ok(Date.now() - s.since.get("dev")! < 1000);
  };
  s.start("goal");
  await s.manage({ action: "add", name: "dev", brief: "work" });
  await s.waitForWorkers();
  assert.deepEqual(seen, ["Thinking", "read_board", "Thinking", "read_board", "Thinking", "read_board", "Thinking"]);
});
