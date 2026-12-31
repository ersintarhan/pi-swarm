import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { limitKind, Limits } from "../limits.ts";
import { Swarm } from "../swarm.ts";

const busy = "429 rate limit exceeded";
const refused = "Meta rejected this Muse Code subscription request (client_attestation_denied).";
const spent = '{"error":{"code":"1308","message":"Usage limit reached for 5 hour"}}';
type Request = { model: string; worker: string; at: number; text: string };

async function fixture(t: TestContext, options: {
  reply: (request: Request, count: number) => string | undefined;
  models?: unknown;
  retry?: object;
}) {
  const file = join(process.env.PI_CODING_AGENT_DIR!, "swarm.json");
  await writeFile(file, JSON.stringify({ models: options.models ?? {} }));
  t.after(() => rm(file, { force: true }));
  const requests: Request[] = [];
  const notes: string[] = [];
  const models = ["a/one", "b/two", "b/three"].map((ref) => {
    const [provider, id] = ref.split("/");
    return { provider, id, api: "openai-completions", contextWindow: 200_000 };
  });
  const ctx = {
    model: models[0], mode: "print", hasUI: false, cwd: process.cwd(), scopedModels: [], isProjectTrusted: () => false,
    ui: { notify: (text: string) => notes.push(text) },
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      getAvailable: () => models,
      streamSimple(model: (typeof models)[0], context: Context) {
        const text = JSON.stringify(context.messages);
        const request = { model: `${model.provider}/${model.id}`, worker: /You are @([\w-]+)/.exec(text)?.[1] ?? "", at: Date.now(), text };
        const error = options.reply(request, requests.push(request));
        const message = {
          role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(),
          content: [{ type: "text", text: error ? "" : `Finished on ${request.model}` }],
          stopReason: error ? "error" : "stop", errorMessage: error,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } as AssistantMessage;
        const stream = createAssistantMessageEventStream();
        stream.push(error ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message });
        return stream;
      },
    },
  } as unknown as ExtensionContext;
  const s = new Swarm({
    appendEntry() {}, appendUsage() {},
    getSettings: () => ({ retry: { maxRetries: 2, baseDelayMs: 40, ...options.retry } }),
  } as unknown as ExtensionAPI, ctx);
  t.after(() => s.stop());
  s.start("goal");
  const add = async (...names: string[]) => {
    for (const name of names) await s.manage({ action: "add", name, brief: "work" });
  };
  const posts = (author: string) => s.board.posts.filter((p) => p.author === author).map((p) => p.body);
  return { s, add, requests, notes, posts };
}

test("limits are told apart from faulty requests", () => {
  assert.equal(limitKind(busy), "busy");
  assert.equal(limitKind("fetch failed"), "busy");
  assert.equal(limitKind(spent), "quota");
  assert.equal(limitKind("insufficient_quota"), "quota");
  assert.equal(limitKind(refused), "refused");
  assert.equal(limitKind("400 invalid tool schema"), undefined);
  assert.equal(limitKind("401 invalid x-api-key"), undefined);
});

test("a busy provider is retried with growing waits and the failure stays out of the conversation", async (t) => {
  const { s, add, requests, posts } = await fixture(t, { reply: (_r, n) => n <= 2 ? busy : undefined });
  await add("dev");
  await s.waitForWorkers();
  assert.equal(requests.length, 3);
  assert.ok(requests[1].at - requests[0].at >= 38);
  assert.ok(requests[2].at - requests[1].at >= 78);
  assert.equal(requests[2].text, requests[0].text);
  assert.equal(s.member("dev").state, "waiting");
  assert.deepEqual(posts("dev").length, 1);
});

test("workers on a throttled provider wait together and return one by one; others continue", async (t) => {
  let limited = true;
  const { s, add, requests } = await fixture(t, {
    models: { other: { model: "b/two" } }, retry: { baseDelayMs: 200 },
    reply: ({ worker }) => {
      if (worker !== "first" || !limited) return undefined;
      limited = false;
      return busy;
    },
  });
  await add("first");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(s.member("first").activity, /Provider busy, retrying in 1s/);
  assert.equal(s.member("first").state, "working");
  await add("second", "other");
  await s.waitForWorkers();
  const at = (worker: string) => requests.filter((r) => r.worker === worker).map((r) => r.at - requests[0].at);
  assert.ok(at("first")[1] >= 195);
  assert.ok(at("second")[0] - at("first")[1] >= 90, "staggered");
  assert.ok(at("other")[0] < 150);
});

test("a spent quota moves to the fallback without waiting, and the team learns from it", async (t) => {
  const { s, add, requests, notes, posts } = await fixture(t, {
    models: { default: { model: ["a/one", "b/two"] } },
    reply: ({ model }) => model === "a/one" ? spent : undefined,
  });
  await add("dev");
  await s.waitForWorkers();
  assert.deepEqual(requests.map((r) => r.model), ["a/one", "b/two"]);
  assert.equal(s.member("dev").model, "b/two");
  assert.match(requests[1].text, /@dev work/);
  assert.ok(notes.some((n) => /@dev: Switched from a\/one to b\/two: usage limit reached/.test(n)));
  // The switch note must not replace the worker's own report.
  assert.equal(posts("dev").length, 2);
  assert.match(posts("dev")[1], /Finished on b\/two/);
  await add("next");
  await s.waitForWorkers();
  assert.deepEqual(requests.slice(2).map((r) => r.model), ["b/two"]);
});

test("a model the provider refuses moves to the fallback at once, and later workers skip it", async (t) => {
  const { s, add, requests, notes } = await fixture(t, {
    models: { default: { model: ["a/one", "b/two"] } },
    reply: ({ model }) => model === "a/one" ? refused : undefined,
  });
  await add("dev");
  await s.waitForWorkers();
  await add("next");
  await s.waitForWorkers();
  assert.deepEqual(requests.map((r) => r.model), ["a/one", "b/two", "b/two"]);
  assert.ok(notes.some((n) => /@dev: Switched from a\/one to b\/two: refused by the provider/.test(n)));
});

test("a worker already on a refused model leaves it with the same reason", async (t) => {
  const { s, add, requests, notes } = await fixture(t, {
    models: { default: { model: ["a/one", "b/two"] } },
    reply: ({ model, worker }) => model === "a/one" && worker === "first" ? refused : undefined,
  });
  await add("second");
  await s.waitForWorkers();
  await add("first");
  await s.waitForWorkers();
  s.wake(s.member("second"), { text: "more" });
  await s.waitForWorkers();
  assert.equal(requests.filter((r) => r.model === "a/one" && r.worker === "second").length, 1);
  assert.ok(notes.some((n) => /@second: Switched from a\/one to b\/two: refused by the provider/.test(n)), notes.join("\n"));
});

test("spread skips a model that reached its limit", async (t) => {
  const { s, add } = await fixture(t, {
    models: { default: { model: ["a/one", "b/two"], spread: true } },
    reply: ({ model }) => model === "a/one" ? spent : undefined,
  });
  await add("dev");
  await s.waitForWorkers();
  assert.equal(s.member("dev").model, "b/two");
  await add("next");
  assert.equal(s.member("next").model, "b/two");
});

test("a draw skips a model that reached its limit", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const { s, add } = await fixture(t, {
    models: { default: { model: [{ id: "a/one", weight: 9 }, { id: "b/two", weight: 1 }] } },
    reply: ({ model }) => model === "a/one" ? spent : undefined,
  });
  await add("dev");
  await s.waitForWorkers();
  await add("next");
  assert.equal(s.member("next").model, "b/two");
});

test("a fallback gets its own thinking level, and the next one the role's again", async (t) => {
  const { s, add } = await fixture(t, {
    models: { default: { model: ["a/one", { id: "b/two", thinking: "max" }, "b/three"], thinking: "high" } },
    reply: ({ model }) => model === "b/three" || (model === "b/two" && ok) ? undefined : spent,
  });
  let ok = true;
  await add("dev");
  assert.equal(s.member("dev").level, "high");
  await s.waitForWorkers();
  assert.deepEqual([s.member("dev").model, s.member("dev").level], ["b/two", "max"]);
  ok = false;
  s.wake(s.member("dev"), { text: "more" });
  await s.waitForWorkers();
  assert.deepEqual([s.member("dev").model, s.member("dev").level], ["b/three", "high"]);
});

test("workers leaving a limited model share the remaining ones", async (t) => {
  for (const [spread, expected] of [[true, "b/three"], [false, "b/two"]] as const) {
    const { s, add } = await fixture(t, {
      models: { hard: { model: ["a/one", "b/two", "b/three"], spread }, busy: { model: "b/two" } },
      reply: ({ model }) => model === "a/one" ? spent : undefined,
    });
    await add("busy", "hard");
    await s.waitForWorkers();
    assert.equal(s.member("hard").model, expected);
  }
});

test("exhausted retries use the fallback too; every model failing pauses with the reason", async (t) => {
  const { s, add, requests, posts } = await fixture(t, {
    models: { default: { model: ["a/one", "b/two"] } }, reply: ({ model }) => model === "a/one" ? busy : spent,
  });
  await add("dev");
  await s.waitForWorkers();
  assert.deepEqual(requests.map((r) => r.model), ["a/one", "a/one", "a/one", "b/two"]);
  assert.equal(s.member("dev").state, "paused");
  assert.match(posts("dev").at(-1)!, /@coordinator Paused: b\/two reached its usage limit/);
  assert.doesNotMatch(posts("dev").join(), /1308/);
});

test("without a configured fallback the model never changes, and other errors aren't retried", async (t) => {
  for (const [error, count, reason] of [[spent, 1, /usage limit/], [busy, 3, /stayed busy/], [refused, 1, /doesn't accept this model from Pi/], ["400 bad schema", 1, /after an error/]] as const) {
    const { s, add, requests, posts } = await fixture(t, { reply: () => error });
    await add("dev");
    await s.waitForWorkers();
    assert.equal(requests.length, count);
    assert.equal(s.member("dev").model, "a/one");
    assert.match(posts("dev").at(-1)!, reason);
  }
  // A model named for one worker replaces the configured list.
  const { s, requests } = await fixture(t, { models: { default: { model: ["a/one", "b/two"] } }, reply: () => spent });
  await s.manage({ action: "add", name: "dev", brief: "work", model: "b/three" });
  await s.waitForWorkers();
  assert.deepEqual(requests.map((r) => r.model), ["b/three"]);
});

test("killing a waiting worker ends its wait", async (t) => {
  const { s, add, requests } = await fixture(t, { retry: { baseDelayMs: 60_000 }, reply: () => busy });
  await add("dev");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await s.manage({ action: "kill", name: "dev" });
  await s.waitForWorkers();
  assert.equal(requests.length, 1);
});

test("a busy error doesn't shorten the pause of a model without quota", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const limits = new Limits();
  limits.exhaust("m/a", "quota");
  limits.exhaust("m/a", "busy");
  t.mock.timers.tick(6 * 60_000);
  assert.equal(limits.exhausted("m/a"), "quota");
  t.mock.timers.tick(25 * 60_000);
  assert.equal(limits.exhausted("m/a"), undefined);
});
