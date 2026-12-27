import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BoardEvent } from "../board.ts";
import { markCheckpoints, thin } from "../checkpoint.ts";
import { contextTokens } from "../compact.ts";
import { Swarm } from "../swarm.ts";

type Call = [name: string, args: Record<string, string>];
const usage = (tokens: number) => ({ input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
let id = 0;
const assistant = (calls: Call[], tokens = 0) => ({
  role: "assistant", provider: "mock", model: "one", api: "openai-completions", timestamp: 0, usage: usage(tokens), stopReason: "toolUse",
  content: [{ type: "thinking", thinking: "PONDER" },
    ...calls.map(([name, args]): ToolCall => ({ type: "toolCall", id: `c${++id}`, name, arguments: args }))],
}) as AssistantMessage;
const result = (text: string, extra = {}) =>
  ({ role: "toolResult", toolCallId: `c${id}`, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 0, ...extra }) as AgentMessage;
const saved = (name: string) => result("saved", { toolName: "checkpoint", details: { anchor: { name, summary: `${name} summary` } } });
const big = (label: string, size = 24_000) => `${label} ${"x".repeat(size)}`;
const mark: Call = ["checkpoint", { name: "one", summary: "SUMMARY" }];

test("a checkpoint clears earlier output and reasoning but keeps calls, short results and the original", () => {
  const long = "w".repeat(3000);
  const history = [assistant([["write", { path: "a", content: long }]]), result(big("OLD")), assistant([["ls", {}]]), result("short"),
    assistant([mark]), saved("one"), assistant([["read", { path: "b" }]]), result(big("NEW"))];
  const copy = structuredClone(history);
  const text = JSON.stringify(thin(history));
  assert.deepEqual(history, copy);
  assert.match(text, /OLD x+…/);
  assert.match(text, /already read this result in full/);
  assert.ok(text.length < 32_000);
  assert.ok(text.includes(long));
  assert.match(text, /"short"/);
  assert.match(text, /SUMMARY/);
  assert.equal(thin(history).at(-1), history.at(-1));
  // Only the turns before the checkpoint lose their reasoning.
  assert.equal(text.match(/PONDER/g)?.length, 2);
  assert.deepEqual(thin(thin(history)), thin(history));
});

test("small amounts wait for a later checkpoint, and output of the checkpoint's own batch stays", () => {
  const small = [assistant([["read", {}]]), result(big("A", 12_000)), assistant([mark]), saved("one")];
  assert.deepEqual(thin(small), small);
  const later = [...small, assistant([["read", {}]]), result(big("B", 12_000)), assistant([mark]), saved("two")];
  assert.ok(JSON.stringify(thin(later)).length < 3000);
  // Later messages never change what an earlier request already sent, so the prompt cache holds.
  assert.deepEqual(thin([...later, assistant([["read", {}]]), result(big("C"))]).slice(0, later.length), thin(later));
  const batch = [assistant([["read", {}]]), result(big("SEEN")), assistant([["read", {}], mark]), result(big("UNSEEN")), saved("one")];
  const text = JSON.stringify(thin(batch));
  assert.match(text, /UNSEEN x{24000}/);
  assert.doesNotMatch(text, /"SEEN x{24000}/);
  const failed = [assistant([["read", {}]]), result(big("A")), assistant([mark]), result("no", { toolName: "checkpoint", isError: true })];
  assert.deepEqual(thin(failed), failed);
});

test("the prefix before the last two checkpoints stays in Anthropic's prompt cache", () => {
  const cache = { type: "ephemeral", ttl: "1h" };
  const request = (history: AgentMessage[]) => {
    const messages = thin(history).map((message) => message.role === "assistant"
      ? { role: "assistant", content: message.content.map((part) => part.type === "toolCall" ? { type: "tool_use", id: part.id.replace("|", "_") } : { ...part }) }
      : { role: "user", content: [{ ...(message as { content: { type: string; text: string }[] }).content[0] }] as { type: string; cache_control?: object }[] });
    messages.at(-1)!.content[0] = { ...messages.at(-1)!.content[0], cache_control: cache } as never;
    const payload = { system: [{ type: "text", cache_control: cache }, { type: "text", cache_control: cache }], tools: [{ type: "tool", cache_control: cache }], messages };
    markCheckpoints(payload, history);
    const marked = messages.flatMap(({ content }, i) => (content.at(-1) as { cache_control?: object }).cache_control ? [i] : []);
    const plain = JSON.stringify(messages, (key, value) => key === "cache_control" ? undefined : value);
    return { marked, messages: JSON.parse(plain) as unknown[], total: JSON.stringify(payload).split('"cache_control"').length - 1, payload };
  };
  const stage = (name: string) => [...Array.from({ length: 15 }, () => [assistant([["read", {}]]), result(big(name, 2000))]).flat(), assistant([mark]), saved(name)];
  const one = stage("one");
  const first = request(one);
  assert.deepEqual(first.marked, [29, 31]);
  const foreign = assistant([mark]);
  (foreign.content[1] as ToolCall).id = "call|1";
  const two = [...one, ...stage("two").slice(0, -2), foreign, saved("two")];
  const second = request(two);
  assert.deepEqual(second.marked, [29, 61, 63]);
  assert.equal(second.total, 4);
  assert.ok(second.payload.system[1].cache_control);
  // What was cached at the first checkpoint is still the start of the request after the second.
  assert.deepEqual(second.messages.slice(0, 30), first.messages.slice(0, 30));
  assert.deepEqual(request([...two, ...stage("three")]).marked, [61, 93, 95]);

  const untouched = request(one.slice(0, 4));
  assert.deepEqual([untouched.marked, untouched.total], [[3], 4]);
});

test("the context size drops at a checkpoint before the provider reports it", () => {
  const history = [assistant([["read", {}]], 1000), result(big("A", 80_000)), assistant([mark], 21_000), saved("one")];
  const tokens = contextTokens(history);
  assert.ok(tokens < 2500, String(tokens));
  assert.ok(contextTokens(history.slice(0, 3)) >= 21_000);
});

async function fixture(t: TestContext, replies: (Call[] | string)[], options: { saved?: BoardEvent[]; output?: number } = {}) {
  const events = options.saved ?? [];
  const requests: string[] = [];
  const model = { provider: "mock", id: "one", api: "openai-completions", contextWindow: 1_000_000 };
  const ctx = {
    model, mode: "print", hasUI: false, cwd: process.cwd(), scopedModels: [], isProjectTrusted: () => false, ui: { notify() {} },
    sessionManager: { getBranch: () => events.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })) },
    modelRegistry: {
      getAvailable: () => [model],
      streamSimple(_model: unknown, context: Context) {
        requests.push(JSON.stringify(context.messages));
        const reply = replies.shift() ?? "Finished";
        const message = typeof reply === "string"
          ? { ...assistant([]), content: [{ type: "text" as const, text: reply }], stopReason: "stop" as const } : assistant(reply);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: typeof reply === "string" ? "stop" : "toolUse", message });
        return stream;
      },
    },
  } as unknown as ExtensionContext;
  const s = new Swarm({
    appendEntry: (_: string, event: BoardEvent) => events.push(event), appendUsage() {}, getSettings: () => ({}),
  } as unknown as ExtensionAPI, ctx);
  s.toolContext = {
    cwd: ctx.cwd,
    tools: [{ name: "read", label: "read", description: "", parameters: { type: "object", properties: { path: { type: "string" } } } }] as never,
    async executeTool(_name: string, args: unknown) {
      return { result: { content: [{ type: "text", text: big(`FILE ${(args as { path: string }).path}`, options.output) }], details: undefined }, isError: false } as never;
    },
  };
  t.after(() => s.stop());
  return { s, requests, events };
}
const read: Call = ["read", { path: "." }];

test("a worker's checkpoint shortens its next request, stays readable and survives a restart", async (t) => {
  const { s, requests, events } = await fixture(t, [[read], [mark], [["checkpoint", {}]], [["checkpoint", { name: "one" }]], [["checkpoint", { name: "none" }]]]);
  s.start("goal");
  await s.manage({ action: "add", name: "dev", brief: "work" });
  await s.waitForWorkers();
  assert.match(requests[1], /FILE \. x{24000}/);
  assert.doesNotMatch(requests[2], /x{24000}/);
  assert.match(requests[2], /SUMMARY/);
  assert.match(requests[3], /- one/);
  assert.match(requests[4], /"text":"SUMMARY"/);
  assert.match(requests[5], /No checkpoint/);
  assert.match(JSON.stringify(s.board.history.get("dev")), /FILE \. x{24000}/);
  s.stop();

  const again = await fixture(t, [], { saved: JSON.parse(JSON.stringify(events)) });
  again.s.restore();
  again.s.wake(again.s.member("dev"), { text: "continue" });
  await again.s.waitForWorkers();
  assert.doesNotMatch(again.requests[0], /x{24000}/);
  assert.match(again.requests[0], /SUMMARY/);
});

test("a long checkpoint name is shortened and a long summary is kept whole", async (t) => {
  const name = `${"n".repeat(79)}🐝 and more`;
  const summary = "S".repeat(24_000);
  const { s, requests } = await fixture(t, [[read], [["checkpoint", { name, summary }]], [["checkpoint", { name }]], [["checkpoint", { name: "over", summary: `${summary}S` }]]]);
  s.start("goal");
  await s.manage({ action: "add", name: "dev", brief: "work" });
  await s.waitForWorkers();
  assert.doesNotMatch(requests[2], /x{24000}/);
  assert.match(requests[2], /Checkpoint \\"n{79}\\" saved/);
  assert.match(requests[3], /"text":"S{24000}"/);
  assert.match(requests[4], /at most 24000 characters/);
});

test("a growing context brings one reminder per 40K tokens, and none right after a checkpoint", async (t) => {
  // Each read adds about 15K tokens.
  const { s, requests } = await fixture(t, [[read], [read], [read], [read], [read], [mark], [read], [read]], { output: 60_000 });
  s.start("goal");
  await s.manage({ action: "add", name: "dev", brief: "work" });
  await s.waitForWorkers();
  const reminders = requests.map((text) => text.match(/Swarm: your context grew by about \d+K/g)?.length ?? 0);
  assert.deepEqual(reminders.slice(0, 6), [0, 0, 0, 0, 1, 1]);
  assert.ok(reminders.slice(6).every((n) => n <= 1), String(reminders));
});
