import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import swarmExtension from "../index.ts";

const skillPath = new URL("../resources/pi-swarm-coordinator/SKILL.md", import.meta.url);

test("the bundled skill is scoped to active coordinator turns and is never discovered as a Pi skill", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-skill-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider();
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [swarmExtension, (pi) => pi.registerProvider(faux.provider)],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader: loader, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  const skill = stripFrontmatter(await readFile(skillPath, "utf8")).trim();
  const pane = stripFrontmatter(await readFile(new URL("../resources/swarm_pane/SKILL.md", import.meta.url), "utf8")).trim();
  const prompts: string[] = [];
  const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  faux.setResponses(Array.from({ length: 8 }, () => ({ messages }) => {
    const tools = getCurrentTools(messages);
    if (tools.some((tool) => tool.name === "swarm_wait") && !tools.some((tool) => tool.name === "swarm"))
      return call("swarm_wait");
    prompts.push(getCurrentSystemPrompt(messages));
    if (prompts.length === 2) return call("swarm", { action: "add", name: "dev", brief: "verify" });
    if (prompts.length === 4) return call("swarm", { action: "finish", summary: "verified" });
    return fauxAssistantMessage("ok");
  }));

  const turn = async (text: string) => {
    await session.prompt(text);
    await session.waitForIdle();
  };
  await turn("A normal turn before Swarm");
  await turn("/swarm Verify the demo");
  await turn("Finish the task");
  await session.reload();
  await turn("Follow up on the same demo");
  await turn("/swarm stop");
  await turn("A normal turn after /swarm stop");
  const events = session.sessionManager.getBranch().flatMap((entry) =>
    entry.type === "custom" && entry.customType === "pi-swarm-v1" &&
    entry.data && typeof entry.data === "object" && "type" in entry.data ? [entry.data.type] : [],
  );
  assert.deepEqual(events.filter((event) => ["start", "complete", "resume", "finish"].includes(String(event))),
    ["start", "complete", "finish"]);
  assert.equal(prompts.length, 7);
  assert.deepEqual(prompts.map((prompt) => prompt.split(skill).length - 1), [0, 1, 1, 1, 1, 1, 0]);
  assert.deepEqual(prompts.map((prompt) => prompt.split(pane).length - 1), [0, 1, 1, 1, 1, 1, 0]);
  assert.ok(prompts.every((prompt) => !/# You are @(monitor|narrator)/.test(prompt)));
  assert.match(prompts[1], /Use the user's language for the swarm title, worker briefs, coordinator board posts, finish summary, and replies/);
  assert.ok(prompts.every((prompt) => !prompt.includes("name: pi-swarm-coordinator")));
  assert.ok(!loader.getSkills().skills.some((entry) => entry.name === "pi-swarm-coordinator"));
});
