import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemMessage, getCurrentTools, type Context } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import swarmExtension from "../index.ts";

const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const script = (code: string) => call("codemode", { code });

/** Runs real Pi sessions: the coordinator adds the workers, whose replies come from `workers` by name. */
async function run(t: TestContext, adds: object[], workers: Record<string, ReturnType<typeof call>[]>, roles: object = { default: { codemode: true } }) {
  const root = await mkdtemp(join(tmpdir(), "pi-swarm-worker-code-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(root, "secret.txt"), "SECRET");
  await writeFile(join(cwd, "a.txt"), "ALPHA");
  await writeFile(join(cwd, "b.txt"), "BETA");
  await writeFile(join(cwd, ".pi", "swarm.json"), JSON.stringify({ models: roles }));
  const faux = fauxProvider();
  const settingsManager = SettingsManager.create(cwd, root);
  const hooks: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd, agentDir: root, settingsManager, noExtensions: true,
    extensionFactories: [swarmExtension, (pi) => {
      pi.registerProvider(faux.provider);
      pi.on("tool_call", (event) => {
        hooks.push(event.toolName);
        if (event.toolName === "bash" && JSON.stringify(event.input).includes("forbidden")) return { block: true, reason: "Denied by policy" };
      });
    }],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: root, settingsManager, resourceLoader: loader, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "print" });
  const requests: Record<string, Context["messages"][]> = {};
  const coordinator = [...adds.map((args) => call("swarm", { action: "add", ...args })), fauxAssistantMessage("Assigned")];
  faux.setResponses(Array.from({ length: 60 }, () => ({ messages }: Context) => {
    const name = JSON.stringify(getCurrentSystemMessage(messages)).match(/You are @([\w-]+), an independent/)?.[1];
    if (!name) return coordinator.shift() ?? fauxAssistantMessage("Noted");
    (requests[name] ??= []).push(structuredClone(messages));
    return workers[name].shift() ?? call("swarm_wait");
  }));
  await session.prompt("/swarm inspect");
  await session.waitForIdle();
  return { cwd, root, hooks, requests, last: (name: string) => JSON.stringify(requests[name].at(-1)) };
}

test("a script makes several calls in one request, in the worker's name and through Pi's hooks", async (t) => {
  const { cwd, hooks, requests, last } = await run(t, [{ name: "dev", brief: "inspect" }], { dev: [
    script(`const [a, b] = await Promise.all([tools.read({ path: "a.txt" }), tools.bash({ command: "cat b.txt; exit 3" })]);
      await tools.write({ path: "out.txt", content: a + b.output + b.exit_code });
      const denied = await tools.bash({ command: "echo forbidden" }).catch((e) => e.message);
      store("n", 7);
      return "GOT " + a + b.output + " " + denied + " " + ALL_TOOLS.map((t) => t.name).sort().join();`),
    script('return "STORED " + load("n")'),
    call("post_to_board", { message: "@coordinator Done", status: "done", wait: true }),
  ] }, { default: { codemode: true, thinking: "off" } });
  assert.equal(requests.dev.length, 3);
  assert.deepEqual(getCurrentTools(requests.dev[0]).map((tool) => tool.name).sort(), ["checkpoint", "codemode", "post_to_board", "read_board", "swarm_wait"]);
  assert.match(JSON.stringify(getCurrentSystemMessage(requests.dev[0])), /through codemode.*### `bash`/);
  assert.match(last("dev"), /GOT ALPHABETA Denied by policy bash,edit,read,write/);
  assert.match(last("dev"), /STORED 7/);
  assert.equal(await readFile(join(cwd, "out.txt"), "utf8"), "ALPHABETA3");
  for (const name of ["read", "write", "bash"]) assert.ok(hooks.includes(name), name);
});

test("scripts can't reach Swarm tools, and a read-only worker stays inside its workspace", async (t) => {
  const { root, last } = await run(t, [{ name: "verifier", brief: "check", readOnly: true }], { verifier: [
    script(`const tried = await Promise.allSettled([
        tools.read({ path: "../secret.txt" }), tools.read({ path: "a.txt" }), tools.read({ file: "a.txt" }),
        ...["bash", "write", "swarm", "post_to_board", "codemode"].map(async (name) => tools[name]({ message: "x", command: "touch made", path: "made", content: "" })),
      ]);
      return tried.map((r) => r.status + ":" + (r.value ?? r.reason.message).slice(0, 60)).join(" | ");`),
  ] });
  const text = last("verifier");
  assert.match(text, /rejected:Outside worker workspace \| fulfilled:ALPHA \| rejected:Validation failed/);
  assert.equal(text.match(/rejected:/g)!.length, 7);
  assert.doesNotMatch(text, /SECRET/);
  await assert.rejects(readFile(join(root, "project", "made")));
});

test("workers in their own copy run scripts there, and more than two scripts run at once", async (t) => {
  const wait = 'await tools.bash({ command: "touch ../ready-$$; for i in $(seq 100); do [ $(ls .. | grep -c ready-) -ge 4 ] && echo ALL$((2+2)) && exit; sleep 0.05; done" })';
  const names = ["w-1", "w-2", "w-3", "w-4"];
  const { last } = await run(t, names.map((name) => ({ name, brief: "inspect" })),
    Object.fromEntries(names.map((name) => [name, [script(`return (${wait}).output`)]])));
  for (const name of names) assert.match(last(name), /ALL4/);

  const isolated = await run(t, [{ name: "copy", brief: "inspect", isolated: true }], { copy: [
    script('await tools.write({ path: "mine.txt", content: "x" }); return (await tools.bash({ command: "pwd; ls" })).output'),
  ] });
  assert.match(isolated.last("copy"), /worktrees[^"]*mine\.txt/);
  await assert.rejects(readFile(join(isolated.cwd, "mine.txt")));
});

test("without the setting workers keep their direct tools, and only the role that asks gets codemode", async (t) => {
  const { requests } = await run(t, [{ name: "plain", brief: "a" }, { name: "easy-x", brief: "b" }], { plain: [], "easy-x": [] }, { easy: { codemode: true } });
  const names = (worker: string) => getCurrentTools(requests[worker][0]).map((tool) => tool.name);
  assert.ok(names("plain").includes("bash") && !names("plain").includes("codemode"));
  assert.ok(names("easy-x").includes("codemode") && !names("easy-x").includes("bash"));
});
