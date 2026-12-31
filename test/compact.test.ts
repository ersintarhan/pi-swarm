import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BoardEvent } from "../board.ts";
import { summarize } from "../compact.ts";
import { Swarm } from "../swarm.ts";

type Reply = { read?: string; text?: string; error?: string; tokens?: number; cut?: boolean; checkpoint?: string };
type Request = { model: string; context: Context; text: string };

async function fixture(t: TestContext, options: {
  replies: Reply[];
  summary?: (request: Request, signal?: AbortSignal) => Reply | Promise<Reply>;
  config?: unknown;
  compaction?: unknown;
  saved?: BoardEvent[];
  window?: number;
  /** Keeps conversations in files, as for a saved session. */
  file?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "pi-swarm-compact-"));
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await rm(root, { recursive: true, force: true });
  });
  for (const name of ["a", "b", "c", "d"]) await writeFile(join(root, name), "");
  if (options.config) await writeFile(join(root, "swarm.json"), JSON.stringify(options.config));
  const saved = options.saved ?? [];
  const turns: Request[] = [];
  const limits: (number | undefined)[] = [];
  const summaries: Request[] = [];
  const notes: string[] = [];
  const usage: string[] = [];
  const models = ["one", "small"].map((id) => ({ provider: "mock", id, api: "openai-completions", contextWindow: options.window ?? 100_000 }));
  const ctx = {
    model: models[0], mode: "print", hasUI: false, cwd: root, scopedModels: [], isProjectTrusted: () => false,
    ui: { notify: (text: string) => notes.push(text) },
    sessionManager: {
      getBranch: () => saved.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })),
      getEntries: () => saved.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })),
      getSessionId: () => "session", getSessionFile: () => options.file ? join(root, "session.jsonl") : undefined,
    },
    modelRegistry: {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
      streamSimple(model: (typeof models)[0], context: Context, opts?: { signal?: AbortSignal; maxTokens?: number }) {
        const request = { model: model.id, context, text: JSON.stringify(context.messages) };
        const summarizing = request.text.includes("<conversation>");
        (summarizing ? summaries : turns).push(request);
        if (!summarizing) limits.push(opts?.maxTokens);
        const stream = createAssistantMessageEventStream();
        void (async () => {
          const reply = summarizing
            ? await (options.summary?.(request, opts?.signal) ?? { text: `SUMMARY ${summaries.length}` })
            : options.replies.shift() ?? { text: "Finished" };
          const { read, text = "", error, tokens = 1000, cut, checkpoint } = reply;
          const call: ToolCall = { type: "toolCall", id: crypto.randomUUID(), ...(checkpoint
            ? { name: "checkpoint", arguments: { name: checkpoint, summary: `SAVED ${checkpoint}` } }
            : { name: "read", arguments: { path: read ?? "" } }) };
          const calls = !!(read || checkpoint);
          const message = {
            role: "assistant", provider: "mock", model: model.id, api: model.api, timestamp: Date.now(),
            content: [calls ? call : { type: "text", text }],
            stopReason: error ? "error" : cut ? "length" : calls ? "toolUse" : "stop",
            errorMessage: error,
            usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } as AssistantMessage;
          if (error) stream.push({ type: "error", reason: "error", error: message });
          else stream.push({ type: "done", reason: cut ? "length" : calls ? "toolUse" : "stop", message });
        })();
        return stream;
      },
    },
  } as unknown as ExtensionContext;
  const pi = {
    appendEntry: (_: string, event: BoardEvent) => saved.push(event),
    appendUsage: (entry: { note: string }) => usage.push(entry.note),
    getSettings: () => ({ compaction: { keepRecentTokens: 1500, ...(options.compaction ?? {}) } }),
  } as unknown as ExtensionAPI;
  const s = new Swarm(pi, ctx);
  s.toolContext = {
    cwd: ctx.cwd,
    tools: [{ name: "read", label: "read", description: "", parameters: { type: "object", properties: { path: { type: "string" } } } }] as never,
    async executeTool(_name: string, args: unknown) {
      const { path } = args as { path: string };
      return { result: { content: [{ type: "text", text: `RESULT ${path} ${"x".repeat(4000)}` }], details: undefined }, isError: false } as never;
    },
  };
  t.after(() => s.stop());
  const add = async () => {
    s.start("goal");
    await s.manage({ action: "add", name: "dev", brief: "ORIGINAL BRIEF" });
    await s.waitForWorkers();
  };
  return { s, add, turns, limits, summaries, notes, usage, saved };
}

/** Every tool result must follow its call, or providers reject the request. */
function assertPaired({ context }: Request) {
  const calls = new Set<string>();
  for (const message of context.messages) {
    if (message.role === "assistant") for (const part of message.content) if (part.type === "toolCall") calls.add(part.id);
    if (message.role === "toolResult") assert.ok(calls.has(message.toolCallId), "orphan tool result");
  }
}

for (const file of [false, true]) test(`a long turn compacts between tool calls, repeatedly, and keeps the full history${file ? " in files" : ""}`, async (t) => {
  const { s, add, turns, summaries, usage, notes } = await fixture(t, {
    file, replies: [{ read: "a" }, { read: "b", tokens: 90_000 }, { read: "c" }, { read: "d", tokens: 90_000 }, { text: "Finished" }],
  });
  await add();
  assert.equal(summaries.length, 2);
  assert.equal(turns.length, 5);
  turns.forEach(assertPaired);
  assert.match(turns[2].text, /SUMMARY 1/);
  assert.match(turns[2].text, /RESULT b/);
  assert.doesNotMatch(turns[2].text, /RESULT a/);
  assert.match(summaries[1].text, /<previous-summary>.*SUMMARY 1/s);
  assert.match(turns[4].text, /SUMMARY 2/);
  assert.doesNotMatch(turns[4].text, /SUMMARY 1|RESULT b/);
  // The system prompt and tools survive.
  assert.match(turns[4].text, /independent swarm worker/);
  assert.match(turns[4].text, /swarm_wait/);
  assert.match(JSON.stringify(s.conversation("dev")), /RESULT a.*RESULT b.*RESULT c.*RESULT d.*Finished/);
  assert.equal(s.conversation("dev").length, 10);
  assert.equal(/RESULT b/.test(JSON.stringify(s.board.history.get("dev"))), !file);
  assert.equal(usage.filter((note) => note === "dev compaction").length, 2);
  assert.ok(notes.some((note) => /@dev compacted: 9\dK → ~\dK/.test(note)));
  assert.equal(s.member("dev").state, "waiting");
});

test("a small context or disabled compaction makes no summary; per-model limits apply", async (t) => {
  const replies = () => [{ read: "a" }, { read: "b", tokens: 60_000 }, { text: "Finished" }];
  const count = async (compaction?: unknown) => {
    const { add, summaries } = await fixture(t, { replies: replies(), compaction });
    await add();
    return summaries.length;
  };
  assert.equal(await count(), 0);
  assert.equal(await count({ modelOverrides: { "mock/one": { reserveTokens: 50_000 } } }), 1);
  assert.equal(await count({ enabled: false, reserveTokens: 50_000 }), 0);
});

test("an overflow error compacts and retries once instead of pausing the worker", async (t) => {
  const overflow = "prompt is too long: 210000 tokens > 200000 maximum";
  const { s, add, summaries, turns } = await fixture(t, {
    replies: [{ read: "a" }, { read: "b" }, { error: overflow }, { text: "Recovered" }],
  });
  await add();
  assert.equal(summaries.length, 1);
  assertPaired(turns[3]);
  assert.equal(s.member("dev").state, "waiting");
  assert.ok(s.board.posts.some((post) => post.author === "dev" && /Recovered/.test(post.body)));

  const again = await fixture(t, { replies: [{ read: "a" }, { read: "b" }, { error: overflow }, { error: overflow }] });
  await again.add();
  assert.equal(again.turns.length, 4);
  assert.equal(again.s.member("dev").state, "paused");
});

test("the configured model summarizes first and the worker's own model is the fallback", async (t) => {
  const { add, summaries } = await fixture(t, {
    replies: [{ read: "a" }, { read: "b", tokens: 90_000 }],
    config: { compaction: { model: ["mock/small"] } },
    summary: ({ model }) => model === "small" ? { error: "429 quota" } : { text: "OWN" },
  });
  await add();
  assert.deepEqual(summaries.map((r) => r.model), ["small", "one"]);
});

test("a failed summary keeps the context and isn't retried on every request", async (t) => {
  const { s, add, summaries, turns, notes } = await fixture(t, {
    replies: [{ read: "a" }, { read: "b", tokens: 90_000 }, { read: "c", tokens: 91_000 }, { text: "Finished" }],
    summary: () => ({ text: "" }),
  });
  await add();
  assert.equal(summaries.length, 1);
  assert.match(turns.at(-1)!.text, /RESULT a/);
  assert.ok(notes.some((note) => /compaction failed.*empty summary/.test(note)));
  assert.equal(s.member("dev").state, "waiting");
});

test("a restored session and a fork continue from the summary", async (t) => {
  const first = await fixture(t, { replies: [{ read: "a" }, { read: "b", tokens: 90_000 }] });
  await first.add();
  first.s.stop();
  const next = await fixture(t, { replies: [], saved: JSON.parse(JSON.stringify(first.saved)) });
  next.s.restore();
  next.s.post("coordinator", "@dev continue");
  await next.s.waitForWorkers();
  await next.s.manage({ action: "add", name: "copy", brief: "take over", fork: "dev" });
  await next.s.waitForWorkers();
  assert.equal(next.turns.length, 2);
  for (const turn of next.turns) {
    assert.match(turn.text, /SUMMARY 1/);
    assert.doesNotMatch(turn.text, /RESULT a/);
    assertPaired(turn);
  }
});

test("killing a worker cancels its running summary", async (t) => {
  let started!: () => void;
  const summarizing = new Promise<void>((resolve) => (started = resolve));
  const { s, add, turns } = await fixture(t, {
    replies: [{ read: "a" }, { read: "b", tokens: 90_000 }],
    summary: (_request, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve({ error: "aborted" }));
      started();
    }),
  });
  const running = add();
  await summarizing;
  assert.equal(s.member("dev").activity, "Compacting");
  await s.manage({ action: "kill", name: "dev" });
  await running;
  assert.equal(turns.length, 2);
  assert.equal(s.board.compactions.size, 0);
});

test("a reply cut off by a full context compacts and is retried, or pauses the worker with a reason", async (t) => {
  const start = [{ read: "a" }, { read: "b" }];
  const { s, add, summaries, turns } = await fixture(t, { replies: [...start, { text: "Half a", cut: true, tokens: 99_000 }, { text: "Recovered" }] });
  await add();
  assert.equal(summaries.length, 1);
  assertPaired(turns[3]);
  assert.equal(turns[3].context.messages.at(-1)!.role, "toolResult");
  assert.doesNotMatch(turns[3].text, /Half a/);
  assert.ok(s.board.posts.some((post) => post.author === "dev" && /Recovered/.test(post.body)));

  const full = { text: "", cut: true, tokens: 99_000 };
  const stuck = await fixture(t, { replies: [...start, full, full], summary: () => ({ error: "bad request" }) });
  await stuck.add();
  assert.equal(stuck.turns.length, 4);
  assert.equal(stuck.s.member("dev").state, "paused");
  const post = stuck.s.board.posts.at(-1)!;
  assert.match(post.body, /@coordinator Paused: my context is full/);
  assert.equal(post.stage, "failed");

  // A long answer that hit the model's own output limit is not a full context.
  const long = await fixture(t, { replies: [{ text: "Long answer", cut: true, tokens: 50_000 }] });
  await long.add();
  assert.equal(long.turns.length, 1);
  assert.ok(long.s.board.posts.some((p) => /Long answer/.test(p.body)));
});

test("a reply lost to the output limit gets a hint, and a second one in a row pauses the worker", async (t) => {
  const lost = { read: "a", cut: true };
  const once = await fixture(t, { replies: [lost, { read: "b" }, lost, { text: "Finished" }] });
  await once.add();
  assert.equal(once.turns.length, 4);
  assert.ok(once.limits.every((limit) => limit === 40_000));
  assertPaired(once.turns[1]);
  assert.match(JSON.stringify(once.turns[1].context.messages.at(-1)), /Keep the next one short/);
  assert.equal(once.s.member("dev").state, "waiting");

  // Thinking alone, without a call or an answer, used to end the turn silently.
  for (const reply of [lost, { text: "", cut: true }]) {
    const twice = await fixture(t, { replies: [reply, reply, { text: "Recovered" }] });
    await twice.add();
    assert.equal(twice.turns.length, 2);
    assert.equal(twice.s.member("dev").state, "paused");
    assert.match(twice.s.board.posts.at(-1)!.body, /@coordinator Paused: two replies in a row hit the output limit/);
    twice.s.post("coordinator", "@dev try a smaller step");
    await twice.s.waitForWorkers();
    assertPaired(twice.turns[2]);
    assert.ok(twice.s.board.posts.some((post) => post.author === "dev" && /Recovered/.test(post.body)));
  }
});

test("a history larger than the model is summarized in parts, with long tool arguments shortened", async (t) => {
  let calls = 0;
  const { s, summaries } = await fixture(t, { replies: [], summary: () => ++calls === 2 ? { error: "429 quota" } : { text: `SUMMARY ${calls}` } });
  const registry = (s as unknown as { ctx: ExtensionContext }).ctx.modelRegistry;
  const messages = Array.from({ length: 120 }, (_, i) => [
    { role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "write", arguments: { path: `file${i}.`, content: "y".repeat(50_000) } }] },
    { role: "toolResult", toolCallId: `c${i}`, toolName: "write", content: [{ type: "text", text: "z".repeat(5000) }] },
  ]).flat() as never[];
  const result = await summarize(messages, "EARLIER", registry.getAvailable(), (model, context, opts) => registry.streamSimple(model, context, opts));
  assert.deepEqual(summaries.map((p) => p.model), ["one", "one", "small", "small"]);
  assert.ok(summaries.every((p) => p.text.length < 100_000 * 2.5));
  assert.match(summaries[0].text, /EARLIER/);
  assert.match(summaries[2].text, /<previous-summary>.*SUMMARY 1/s); // Goes on after the part that worked.
  for (let i = 0; i < 120; i++) assert.ok(summaries.some((p) => p.text.includes(`file${i}.`)), `file${i} is missing`);
  assert.match(summaries[0].text, /49000 more characters/);
  assert.equal(result.summary, "SUMMARY 4");
  assert.equal(result.usages.length, 3);
});

test("a checkpoint that leaves a large context compacts it right away", async (t) => {
  const run = async (tokens: number, options: Partial<Parameters<typeof fixture>[1]> = {}) => {
    const { add, summaries, turns } = await fixture(t, {
      window: 600_000,
      replies: [{ read: "a" }, { read: "b", tokens }, { checkpoint: "one", tokens }, { read: "c" }, { text: "Finished" }],
      ...options,
    });
    await add();
    turns.forEach(assertPaired);
    return { summaries, turns };
  };
  const { summaries, turns } = await run(250_000);
  assert.equal(summaries.length, 1);
  assert.doesNotMatch(turns[2].text, /SUMMARY/); // Not in the middle of a stage.
  assert.match(turns[3].text, /SUMMARY 1/);
  assert.match(turns[3].text, /SAVED one/);
  assert.equal((await run(150_000)).summaries.length, 0);
  assert.equal((await run(250_000, { compaction: { enabled: false } })).summaries.length, 0);

  // If it fails, a context that fills up later in the same turn is still compacted.
  let calls = 0;
  const later = await run(0, {
    replies: [{ read: "a" }, { read: "b" }, { checkpoint: "one", tokens: 250_000 }, { read: "c", tokens: 590_000 }, { text: "Finished" }],
    summary: () => ++calls === 1 ? { error: "bad request" } : { text: "LATER" },
  });
  assert.equal(later.summaries.length, 2);
  assert.match(later.turns[4].text, /LATER/);
});
