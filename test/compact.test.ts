import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BoardEvent } from "../board.ts";
import { Swarm } from "../swarm.ts";

type Reply = { read?: string; text?: string; error?: string; tokens?: number };
type Request = { model: string; context: Context; text: string };

async function fixture(t: TestContext, options: {
  replies: Reply[];
  summary?: (request: Request, signal?: AbortSignal) => Reply | Promise<Reply>;
  config?: unknown;
  compaction?: unknown;
  saved?: BoardEvent[];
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
  const summaries: Request[] = [];
  const notes: string[] = [];
  const usage: string[] = [];
  const models = ["one", "small"].map((id) => ({ provider: "mock", id, api: "openai-completions", contextWindow: 100_000 }));
  const ctx = {
    model: models[0], mode: "print", hasUI: false, cwd: root, scopedModels: [], isProjectTrusted: () => false,
    ui: { notify: (text: string) => notes.push(text) },
    sessionManager: { getBranch: () => saved.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })) },
    modelRegistry: {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
      streamSimple(model: (typeof models)[0], context: Context, opts?: { signal?: AbortSignal }) {
        const request = { model: model.id, context, text: JSON.stringify(context.messages) };
        const summarizing = request.text.includes("<conversation>");
        (summarizing ? summaries : turns).push(request);
        const stream = createAssistantMessageEventStream();
        void (async () => {
          const reply = summarizing
            ? await (options.summary?.(request, opts?.signal) ?? { text: `SUMMARY ${summaries.length}` })
            : options.replies.shift() ?? { text: "Finished" };
          const { read, text = "", error, tokens = 1000 } = reply;
          const call: ToolCall = { type: "toolCall", id: crypto.randomUUID(), name: "read", arguments: { path: read ?? "" } };
          const message = {
            role: "assistant", provider: "mock", model: model.id, api: model.api, timestamp: Date.now(),
            content: [read ? call : { type: "text", text }],
            stopReason: error ? "error" : read ? "toolUse" : "stop",
            errorMessage: error,
            usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } as AssistantMessage;
          if (error) stream.push({ type: "error", reason: "error", error: message });
          else stream.push({ type: "done", reason: read ? "toolUse" : "stop", message });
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
  return { s, add, turns, summaries, notes, usage, saved };
}

/** Every tool result must follow its call, or providers reject the request. */
function assertPaired({ context }: Request) {
  const calls = new Set<string>();
  for (const message of context.messages) {
    if (message.role === "assistant") for (const part of message.content) if (part.type === "toolCall") calls.add(part.id);
    if (message.role === "toolResult") assert.ok(calls.has(message.toolCallId), "orphan tool result");
  }
}

test("a long turn compacts between tool calls, repeatedly, and keeps the full history", async (t) => {
  const { s, add, turns, summaries, usage, notes } = await fixture(t, {
    replies: [{ read: "a" }, { read: "b", tokens: 90_000 }, { read: "c" }, { read: "d", tokens: 90_000 }, { text: "Finished" }],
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
  assert.match(JSON.stringify(s.board.history.get("dev")), /RESULT a/);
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
