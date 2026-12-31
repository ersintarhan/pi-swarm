import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describeLimits, describeRoles, loadConfig, roleConfig } from "../config.ts";
import { Swarm } from "../swarm.ts";

async function fixture(t: TestContext, global?: unknown, project?: unknown, trusted = true) {
  const root = await mkdtemp(join(tmpdir(), "pi-swarm-config-"));
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, "project");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const text = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);
  if (global !== undefined) await writeFile(join(root, "swarm.json"), text(global));
  if (project !== undefined) await writeFile(join(cwd, ".pi", "swarm.json"), text(project));
  return { root, cwd, isProjectTrusted: () => trusted };
}

function swarm(t: TestContext, base: Awaited<ReturnType<typeof fixture>>, more: { provider: string; id: string }[] = []) {
  const model = { provider: "mock", id: "session" };
  const ctx = {
    ...base, model, thinkingLevel: "high", mode: "print", hasUI: false, scopedModels: [], ui: { notify() {} },
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      getAvailable: () => [model, ...["a", "b", "cheap"].map((id) => ({ provider: "mock", id })), ...more],
      streamSimple() { throw new Error("offline"); },
    },
  } as unknown as ExtensionContext;
  const s = new Swarm({ appendEntry() {}, appendUsage() {}, getSettings: () => ({}) } as unknown as ExtensionAPI, ctx);
  t.after(() => s.stop());
  s.start("goal");
  const picked = (name: string) => [s.member(name).model, s.member(name).level];
  return { s, picked };
}

test("project roles override global ones field by field, only when trusted", async (t) => {
  const global = { models: { default: { model: "mock/a", thinking: "low" }, verifier: { model: "mock/a", thinking: "high" } } };
  const project = { models: { verifier: { model: "mock/b" } } };
  const ctx = await fixture(t, global, project);
  assert.deepEqual(loadConfig(ctx).models.verifier, { model: "mock/b", thinking: "high" });
  assert.deepEqual(loadConfig(ctx).models.default, { model: "mock/a", thinking: "low" });
  assert.deepEqual(loadConfig({ ...ctx, isProjectTrusted: () => false }).models, global.models);
});

test("the longest matching role wins and inherits missing fields from default", () => {
  const models = { default: { model: "m/a", thinking: "low" }, test: { model: "m/b" }, "test-api": { model: "m/c" } } as const;
  assert.deepEqual(roleConfig(models, "test-2"), { model: "m/b", thinking: "low" });
  assert.deepEqual(roleConfig(models, "test-api-1"), { model: "m/c", thinking: "low" });
  assert.deepEqual(roleConfig(models, "tester"), { model: "m/a", thinking: "low" });
  assert.deepEqual(roleConfig({}, "tester"), {});
  assert.match(describeRoles(models), /test \(m\/b\).*test-api \(m\/c\)/);
  assert.equal(describeRoles({ default: { model: "m/a" }, monitor: {} }), "");
  assert.match(describeRoles({ frontend: { model: "m/a", skills: ["svelte"] }, docs: { skills: ["prose"] } }), /frontend \(m\/a; skills: svelte\), docs \(skills: prose\)/);
});

test("missing files are fine; broken ones name the file", async (t) => {
  assert.deepEqual(loadConfig(await fixture(t)), { models: {}, compactionModels: [], maxWorkers: 12 });
  for (const bad of ["{", { models: { a: { thinking: "huge" } } }, { model: {} }, { maxWorkers: 0 }, { models: { a: { max: 13 } } }, { models: { a: { model: "no-provider" } } },
    { models: { a: { model: [{ id: "m/a", weight: -1 }] } } }, { models: { a: { model: { id: "m/a", thinking: "huge" } } } }, { models: { a: { model: [{ weight: 1 }] } } }]) {
    const ctx = await fixture(t, bad);
    assert.throws(() => loadConfig(ctx), /swarm\.json/);
  }
});

test("workers, groups and monitor use their roles; an explicit model wins", async (t) => {
  const { s, picked } = swarm(t, await fixture(t, {
    models: { verifier: { model: "mock/a", thinking: "medium" }, monitor: { model: "mock/cheap", thinking: "off" } },
  }));
  await s.manage({ action: "add", name: "verifier", count: 2, brief: "check" });
  await s.manage({ action: "add", name: "parser", brief: "write" });
  await s.manage({ action: "add", name: "verifier-docs", brief: "check", model: "mock/b" });
  await s.waitForWorkers();
  assert.deepEqual(picked("verifier-2"), ["mock/a", "medium"]);
  assert.deepEqual(picked("monitor"), ["mock/cheap", "off"]);
  assert.deepEqual(picked("parser"), ["mock/session", "high"]);
  assert.deepEqual(picked("verifier-docs"), ["mock/b", "medium"]);
});

test("limits count live workers of a role, whatever their suffix, and are not inherited", async (t) => {
  const { s } = swarm(t, await fixture(t, { maxWorkers: 9, models: { verifier: { max: 1 } } }, { maxWorkers: 4, models: { default: { max: 2 } } }));
  const add = (name: string, count?: number) => s.manage({ action: "add", name, count, brief: "work" });
  await add("verifier");
  await assert.rejects(add("verifier-kasa"), /Maximum 1 live verifier worker \(swarm\.json\)\. Live: @verifier\./);
  await assert.rejects(add("dev", 3), /Maximum 2 live default workers.*Live: none/);
  await add("dev", 2);
  await assert.rejects(add("other"), /Maximum 2 live default workers/);
  assert.equal(s.board.tasks.length, 3);
  await s.waitForWorkers();
  await s.manage({ action: "kill", name: "verifier" });
  await add("verifier-b");
  await assert.rejects(add("docs", 2), /Maximum 4 live workers plus monitor/);
});

test("the coordinator is told the limits", () => {
  assert.equal(describeLimits({ models: { verifier: {} }, maxWorkers: 12 }), "");
  assert.match(describeLimits({ models: { verifier: { max: 1 }, default: { max: 2 } }, maxWorkers: 4 }), /at most 4 in total, 1 verifier, 2 without a configured role\./);
});

test("an unavailable configured model stops the add before any worker exists", async (t) => {
  const { s } = swarm(t, await fixture(t, { models: { monitor: { model: "mock/gone" } } }));
  await assert.rejects(s.manage({ action: "add", name: "parser", brief: "write" }), /swarm\.json model for @monitor.*mock\/gone/);
  assert.deepEqual([...s.board.members.keys()], ["coordinator"]);
});

test("spread starts workers on the least used provider and keeps the rest as fallbacks", async (t) => {
  const list = ["mock/a", "other/x", "mock/b"];
  const { s } = swarm(t, await fixture(t, {
    models: { default: { model: list, spread: true }, verifier: { model: ["mock/cheap", "mock/a"] } },
  }), [{ provider: "other", id: "x" }]);
  await s.manage({ action: "add", name: "dev", count: 4, brief: "write" });
  await s.manage({ action: "add", name: "verifier", count: 2, brief: "check" });
  const models = (name: string) => s.member(name).models;
  assert.deepEqual([1, 2, 3, 4].map((i) => s.member(`dev-${i}`).model), ["mock/a", "other/x", "mock/b", "other/x"]);
  assert.deepEqual(models("dev-2"), ["other/x", "mock/b", "mock/a"]);
  // A list of its own is an ordered list again, although default spreads.
  assert.deepEqual([s.member("verifier-1").model, s.member("verifier-2").model], ["mock/cheap", "mock/cheap"]);
  assert.equal(s.member("monitor").model, "mock/a");
  // The verifiers count too, because they use the same quota.
  await s.manage({ action: "add", name: "later", brief: "write" });
  assert.equal(s.member("later").model, "other/x");

  await s.manage({ action: "add", name: "hard", brief: "write", model: "mock/b" });
  assert.deepEqual([s.member("hard").model, models("hard")], ["mock/b", ["mock/b", "mock/a", "other/x"]]);
  await s.manage({ action: "add", name: "outside", brief: "write", model: "mock/cheap" });
  assert.deepEqual([s.member("outside").model, models("outside")], ["mock/cheap", undefined]);
  await s.waitForWorkers();
  await s.manage({ action: "model", name: "outside", model: "other/x" });
  assert.deepEqual(models("outside"), ["other/x", "mock/b", "mock/a"]);
});

test("spread belongs to its model list, across roles and files", async (t) => {
  const ctx = await fixture(t, { models: { default: { model: ["m/a", "m/b"], spread: true, thinking: "low" } } }, { models: { default: { model: ["m/c", "m/d"] } } });
  assert.deepEqual(loadConfig(ctx).models.default, { model: ["m/c", "m/d"], thinking: "low" });
  const models = { default: { model: ["m/a", "m/b"], spread: true }, verifier: { model: ["m/c", "m/a"] }, docs: { thinking: "low" } } as const;
  const roles = models as unknown as Parameters<typeof roleConfig>[0];
  assert.equal(roleConfig(roles, "verifier").spread, undefined);
  assert.equal(roleConfig(roles, "docs").spread, true);
  assert.match(describeRoles(roles), /verifier \(m\/c\), docs\..*docs: m\/a, m\/b; any other name: m\/a, m\/b\./);
  assert.match(describeRoles({ default: roles.default }), /^Swarm spreads.*any other name: m\/a, m\/b/);
});

test("weights decide how often a worker starts on each model; 0 is only a fallback", async (t) => {
  const { s } = swarm(t, await fixture(t, {
    models: { verifier: { model: [{ id: "mock/a", weight: 70 }, { id: "mock/b", weight: 30 }, { id: "mock/cheap", weight: 0 }], spread: true } },
  }));
  const random = t.mock.method(Math, "random");
  const start = async (name: string, value: number) => {
    random.mock.mockImplementation(() => value);
    await s.manage({ action: "add", name, brief: "check" });
    return s.member(name).model;
  };
  // Nobody else is live at first, and the draw doesn't depend on who is.
  assert.equal(await start("verifier-1", 0.71), "mock/b");
  assert.equal(await start("verifier-2", 0.69), "mock/a");
  assert.equal(await start("verifier-3", 0.999), "mock/b");
  assert.equal(await start("verifier-4", 0), "mock/a");
  assert.deepEqual(s.member("verifier-1").models, ["mock/b", "mock/cheap", "mock/a"]);
  await s.manage({ action: "add", name: "verifier-5", brief: "check", model: "mock/cheap" });
  assert.equal(s.member("verifier-5").model, "mock/cheap");
});

test("a model's own thinking level wins over the role's, also after a manual change", async (t) => {
  const { s, picked } = swarm(t, await fixture(t, {
    models: {
      hard: { model: ["mock/a", { id: "mock/b", thinking: "max" }], thinking: "medium" },
      docs: { model: { id: "mock/b", thinking: "low" } },
    },
  }));
  await s.manage({ action: "add", name: "hard", brief: "write" });
  await s.manage({ action: "add", name: "hard-2", brief: "write", model: "mock/b" });
  await s.manage({ action: "add", name: "docs", brief: "write" });
  assert.deepEqual([picked("hard"), picked("hard-2"), picked("docs")], [["mock/a", "medium"], ["mock/b", "max"], ["mock/b", "low"]]);
  await s.waitForWorkers();
  await s.manage({ action: "model", name: "hard", model: "mock/b" });
  assert.deepEqual(picked("hard"), ["mock/b", "max"]);
  await s.manage({ action: "model", name: "hard-2", model: "mock/a" });
  assert.deepEqual(picked("hard-2"), ["mock/a", "medium"]);
  // Outside the list the role's level applies, then the coordinator's.
  await s.waitForWorkers();
  await s.manage({ action: "model", name: "hard", model: "mock/cheap" });
  await s.manage({ action: "model", name: "docs", model: "mock/cheap" });
  assert.deepEqual([picked("hard"), picked("docs")], [["mock/cheap", "medium"], ["mock/cheap", "high"]]);
});

test("the coordinator sees weighted lists like spread ones", () => {
  const verifier = { model: [{ id: "m/a", weight: 2 }, "m/b"] };
  assert.match(describeRoles({ verifier }), /verifier\. .*verifier: m\/a, m\/b\./);
  assert.match(describeRoles({ verifier: { model: [{ id: "m/a", thinking: "max" }, "m/b"] } }), /verifier \(m\/a\)/);
});
