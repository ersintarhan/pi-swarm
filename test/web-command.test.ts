import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession, createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import swarmExtension from "../index.ts";

const WEB_SESSIONS_KEY = Symbol.for("pi-swarm.web-sessions");
const getRegistry = () =>
  (globalThis as Record<symbol, Map<string, Record<string, unknown>> | undefined>)[WEB_SESSIONS_KEY];

const call = (name: string, args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

async function openEvents(t: TestContext, url: string) {
  const events = await fetch(new URL("events", url), { signal: AbortSignal.timeout(5000) });
  assert.equal(events.status, 200);
  const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  const until = async (marker: string) => {
    let data = "";
    while (!data.includes(marker) || !data.endsWith("\n\n")) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      data += value;
    }
    return data;
  };
  return { reader, until };
}

async function createTestSession(t: TestContext, cwd: string, notices: string[], replies: ReturnType<typeof fauxAssistantMessage>[]) {
  const faux = fauxProvider();
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode: "only" } });
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [createCodemodeExtension(), swarmExtension, (pi) => pi.registerProvider(faux.provider)],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader: loader, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(async () => {
    await session.prompt("/swarm web stop").catch(() => {});
    session.dispose();
  });
  await session.bindExtensions({ mode: "print" });
  faux.setResponses(Array.from({ length: replies.length + 4 }, () => ({ messages }) =>
    getCurrentTools(messages).some((tool) => tool.name === "swarm_wait") ? call("swarm_wait") : replies.shift()!,
  ));
  const turn = async (text: string) => {
    await session.prompt(text);
    await session.waitForIdle();
  };
  const web = async () => {
    notices.length = 0;
    await turn("/swarm web");
    const url = notices.join("\n").match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)?.[0];
    assert.ok(url);
    return url;
  };
  return { session, turn, web };
}

test("/swarm completes web first and offers stop only after its space", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-complete-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { session } = await createTestSession(t, cwd, [], []);
  const command = session.extensionRunner.getCommand("swarm");
  assert.ok(command);
  const provider = new CombinedAutocompleteProvider([command], cwd);
  const suggest = (input: string) => provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
  for (const [args, label, result] of [
    ["w", "web", "web"], ["web", "web", "web"], ["web ", "stop", "web stop"],
    ["web s", "stop", "web stop"], ["web  st", "stop", "web stop"], ["web sto", "stop", "web stop"],
    ["web stop", "stop", "web stop"],
    ["s", "stop", "stop"], ["stop", "stop", "stop"], ["b", "board", "board"],
  ]) {
    const input = `/swarm ${args}`;
    const menu = await suggest(input);
    assert.ok(menu, input);
    assert.deepEqual(menu.items.map((item) => item.label), [label], input);
    const selected = provider.applyCompletion([input], 0, input.length, menu.items[0], menu.prefix);
    assert.deepEqual(selected.lines, [`/swarm ${result}`]);
    assert.equal(selected.cursorCol, selected.lines[0].length);
  }
  for (const input of ["/swarm ", "/swarm webst", "/swarm web site", "/swarm web stop "])
    assert.equal(await suggest(input), null, input);
});

function disableBrowser(t: TestContext) {
  const ci = process.env.CI;
  process.env.CI = "true"; // Never open a user's browser.
  t.after(() => { if (ci === undefined) delete process.env.CI; else process.env.CI = ci; });
}

test("codemode-only: /swarm web follows the session, auto-reopens on reload, and respects stop/tree", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-web-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  disableBrowser(t);
  const notices: string[] = [];
  t.mock.method(console, "error", (message: string) => notices.push(message));
  const replies = [
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "dev", brief: "Check cards" })' }),
    fauxAssistantMessage("Assigned"),
    call("codemode", { code: 'return await tools.swarm({ action: "finish", summary: "Verified cards" })' }),
    fauxAssistantMessage("Finished"),
  ];
  const { session, turn, web } = await createTestSession(t, cwd, notices, replies);

  await turn("/swarm web");
  assert.match(notices.join("\n"), /No active swarm/i);
  assert.equal(session.messages.length, 0);

  await turn("/swarm check cards");
  const url = await web();
  assert.equal(await web(), url);
  const { reader, until } = await openEvents(t, url);
  assert.match(await until("Check cards"), /"completed":false/);
  await turn("Finish now");
  assert.match(await until('"completed":true'), /Verified cards/);
  assert.equal(await web(), url);

  await turn("/swarm web stop");
  assert.equal((await reader.read()).done, true);
  await assert.rejects(fetch(url));

  const next = await web();
  assert.notEqual(next, url);

  // Reload automatically reopens the web server on the exact same port & capability URL.
  notices.length = 0;
  await session.reload();
  assert.equal((await fetch(next)).status, 200);
  const reopened = await openEvents(t, next);
  assert.match(await reopened.until("Verified cards"), /"completed":true/);
  await reopened.reader.cancel();
  // Calling /swarm web reuses the auto-reopened server instead of starting a duplicate.
  assert.equal(await web(), next);

  // Explicit /swarm web stop prevents reload from auto-reopening.
  await turn("/swarm web stop");
  await assert.rejects(fetch(next));
  await session.reload();
  await assert.rejects(fetch(next));
  notices.length = 0;
  await turn("/swarm web stop");
  assert.match(notices.join("\n"), /not running/i);

  const restored = await web();
  const sessionId = session.sessionManager.getSessionId();
  const point = session.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.ok(point);
  assert.equal((await session.navigateTree(point.id)).cancelled, false);
  await assert.rejects(fetch(restored));
  assert.equal(getRegistry()?.has(sessionId), false);
  // Reload after session_tree must not auto-reopen.
  await session.reload();
  await assert.rejects(fetch(restored));
  assert.equal(getRegistry()?.has(sessionId), false);

  const branch = await web();
  await turn("/swarm stop");
  await assert.rejects(fetch(branch));
  assert.equal(getRegistry()?.has(sessionId), false);
  // Reload after /swarm stop must not auto-reopen.
  await session.reload();
  await assert.rejects(fetch(branch));
  assert.equal(getRegistry()?.has(sessionId), false);

  assert.equal(replies.length, 0);
  const branchJson = JSON.stringify(session.sessionManager.getBranch());
  for (const capabilityUrl of [url, next, restored, branch]) {
    assert.ok(!branchJson.includes(capabilityUrl));
  }
});

test("reload switches to a new port when the previous port is occupied", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-web-fallback-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  disableBrowser(t);
  const notices: string[] = [];
  t.mock.method(console, "error", (message: string) => notices.push(message));
  const replies = [
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "dev", brief: "Fallback check" })' }),
    fauxAssistantMessage("Assigned"),
  ];
  const { session, turn, web } = await createTestSession(t, cwd, notices, replies);

  await turn("/swarm fallback check");
  const initialUrl = await web();
  const initialParsed = new URL(initialUrl);
  const initialPort = Number(initialParsed.port);
  assert.ok(initialPort > 0);

  const blocker = createNetServer();
  let blockerListening = false;
  t.after(async () => {
    if (!blockerListening) return;
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  });

  notices.length = 0;
  await session.reload({
    beforeSessionStart: async () => {
      // Old web server must already be closed during session_shutdown before reload restarts.
      await assert.rejects(fetch(initialUrl));
      await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(initialPort, "127.0.0.1", () => {
          blocker.off("error", reject);
          blockerListening = true;
          resolve();
        });
      });
    },
  });

  const fallbackUrl = notices.join("\n").match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)?.[0];
  assert.ok(fallbackUrl, `Expected fallback URL notice, got: ${notices.join("\n")}`);
  const fallbackParsed = new URL(fallbackUrl);
  assert.notEqual(Number(fallbackParsed.port), initialPort);
  assert.equal(fallbackParsed.pathname, initialParsed.pathname);
  assert.equal((await fetch(fallbackUrl)).status, 200);
  const reopened = await openEvents(t, fallbackUrl);
  assert.match(await reopened.until("Fallback check"), /"completed":false/);
  await reopened.reader.cancel();
  assert.equal(await web(), fallbackUrl);

  // Release the blocker and reload again: must now reuse the new port seamlessly.
  await new Promise<void>((resolve) => blocker.close(() => resolve()));
  blockerListening = false;
  notices.length = 0;
  await session.reload();
  assert.equal((await fetch(fallbackUrl)).status, 200);
  assert.equal(await web(), fallbackUrl);

  const branchJson = JSON.stringify(session.sessionManager.getBranch());
  assert.ok(!branchJson.includes(initialUrl));
  assert.ok(!branchJson.includes(fallbackUrl));
});

test("per-session isolation: concurrent sessions keep independent web servers across reload and stop", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-web-iso-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  disableBrowser(t);
  const notices: string[] = [];
  t.mock.method(console, "error", (message: string) => notices.push(message));

  const repliesA = [
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "alpha-dev", brief: "Alpha board work" })' }),
    fauxAssistantMessage("Alpha assigned"),
  ];
  const repliesB = [
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "beta-dev", brief: "Beta board work" })' }),
    fauxAssistantMessage("Beta assigned"),
    call("codemode", { code: 'return await tools.swarm({ action: "finish", summary: "Beta verified" })' }),
    fauxAssistantMessage("Beta finished"),
  ];

  const a = await createTestSession(t, cwd, notices, repliesA);
  const b = await createTestSession(t, cwd, notices, repliesB);
  assert.notEqual(a.session.sessionManager.getSessionId(), b.session.sessionManager.getSessionId());

  await a.turn("/swarm alpha task");
  await b.turn("/swarm beta task");

  const urlA = await a.web();
  const urlB = await b.web();
  assert.notEqual(urlA, urlB);
  assert.notEqual(new URL(urlA).port, new URL(urlB).port);

  const streamA = await openEvents(t, urlA);
  const streamB = await openEvents(t, urlB);
  const snapA = await streamA.until("Alpha board work");
  const snapB = await streamB.until("Beta board work");
  assert.ok(!snapA.includes("Beta board work"));
  assert.ok(!snapB.includes("Alpha board work"));

  // Reloading session A must reopen session A on urlA without disturbing session B's server or live SSE stream.
  await a.session.reload();
  assert.equal((await streamA.reader.read()).done, true);
  assert.equal((await fetch(urlA)).status, 200);
  const streamA2 = await openEvents(t, urlA);
  const snapA2 = await streamA2.until("Alpha board work");
  assert.ok(!snapA2.includes("Beta board work"));
  await streamA2.reader.cancel();

  // Session B stays live and pushes updates over its original SSE stream.
  assert.equal((await fetch(urlB)).status, 200);
  await b.turn("Finish beta");
  assert.match(await streamB.until('"completed":true'), /Beta verified/);

  // Stopping session A's web server must not affect session B's web server.
  await a.turn("/swarm web stop");
  await assert.rejects(fetch(urlA));
  assert.equal((await fetch(urlB)).status, 200);
  assert.equal(await b.web(), urlB);

  // Stopping session B closes its server cleanly and cleans up the per-session registry.
  await b.turn("/swarm web stop");
  assert.equal((await streamB.reader.read()).done, true);
  await assert.rejects(fetch(urlB));

  const registry = getRegistry();
  assert.equal(registry?.has(a.session.sessionManager.getSessionId()), false);
  assert.equal(registry?.has(b.session.sessionManager.getSessionId()), false);
});

test("non-reload session_shutdown (new/quit) and non-reload session_start clean up registry entries", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-web-runtime-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  disableBrowser(t);
  const notices: string[] = [];
  t.mock.method(console, "error", (message: string) => notices.push(message));

  const faux = fauxProvider();
  const replies = [
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "dev", brief: "Runtime session 1" })' }),
    fauxAssistantMessage("Assigned 1"),
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "dev", brief: "Runtime session 2" })' }),
    fauxAssistantMessage("Assigned 2"),
  ];
  faux.setResponses(Array.from({ length: 8 }, () => ({ messages }) =>
    getCurrentTools(messages).some((tool) => tool.name === "swarm_wait") ? call("swarm_wait") : replies.shift()!,
  ));

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: runtimeCwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode: "only" } });
      const services = await createAgentSessionServices({
        cwd: runtimeCwd,
        agentDir,
        settingsManager,
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [createCodemodeExtension(), swarmExtension, (pi) => pi.registerProvider(faux.provider)],
        },
      });
      const result = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: faux.getModel(),
      });
      return { ...result, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) },
  );
  runtime.setRebindSession(async (session) => {
    await session.bindExtensions({ mode: "print" });
  });
  let disposed = false;
  t.after(async () => {
    if (!disposed) await runtime.dispose();
  });
  await runtime.session.bindExtensions({ mode: "print" });

  const turn = async (text: string) => {
    await runtime.session.prompt(text);
    await runtime.session.waitForIdle();
  };
  const web = async () => {
    notices.length = 0;
    await turn("/swarm web");
    const url = notices.join("\n").match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)?.[0];
    assert.ok(url);
    return url;
  };

  // Session 1 starts web, then /new triggers session_shutdown(reason: "new").
  const sessionId1 = runtime.session.sessionManager.getSessionId();
  await turn("/swarm runtime 1");
  const url1 = await web();
  assert.equal((await fetch(url1)).status, 200);
  assert.equal(getRegistry()?.has(sessionId1), true);

  assert.equal((await runtime.newSession()).cancelled, false);
  await assert.rejects(fetch(url1));
  assert.equal(getRegistry()?.has(sessionId1), false);

  // Session 2 starts web, then runtime.dispose() triggers session_shutdown(reason: "quit").
  const sessionId2 = runtime.session.sessionManager.getSessionId();
  assert.notEqual(sessionId2, sessionId1);
  await turn("/swarm runtime 2");
  const url2 = await web();
  assert.equal((await fetch(url2)).status, 200);
  assert.equal(getRegistry()?.has(sessionId2), true);

  await runtime.dispose();
  disposed = true;
  await assert.rejects(fetch(url2));
  assert.equal(getRegistry()?.has(sessionId2), false);

  // Non-reload session_start clears any stale unowned reopen entry left behind by a failed reload.
  const staleSessionManager = SessionManager.inMemory(cwd);
  const staleId = staleSessionManager.getSessionId();
  const store = globalThis as Record<symbol, Map<string, Record<string, unknown>> | undefined>;
  const map = store[WEB_SESSIONS_KEY] ?? new Map<string, Record<string, unknown>>();
  store[WEB_SESSIONS_KEY] = map;
  map.set(staleId, { generation: 1, reopen: true, port: 45123, token: "a".repeat(48) });

  const staleFaux = fauxProvider();
  const staleReplies = [
    call("codemode", { code: 'return await tools.swarm({ action: "add", name: "dev", brief: "Stale check" })' }),
    fauxAssistantMessage("Assigned"),
  ];
  staleFaux.setResponses(Array.from({ length: 4 }, () => ({ messages }) =>
    getCurrentTools(messages).some((tool) => tool.name === "swarm_wait") ? call("swarm_wait") : staleReplies.shift()!,
  ));
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode: "only" } });
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true,
    extensionFactories: [createCodemodeExtension(), swarmExtension, (pi) => pi.registerProvider(staleFaux.provider)],
  });
  await loader.reload();
  const { session: staleSession } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, resourceLoader: loader, model: staleFaux.getModel(),
    sessionManager: staleSessionManager,
  });
  t.after(async () => {
    await staleSession.prompt("/swarm web stop").catch(() => {});
    staleSession.dispose();
  });
  await staleSession.bindExtensions({ mode: "print" });

  // Stale entry must already be cleared on startup session_start.
  assert.equal(getRegistry()?.has(staleId), false);
  await staleSession.prompt("/swarm stale check");
  await staleSession.waitForIdle();
  await staleSession.reload();
  assert.equal(getRegistry()?.has(staleId), false);
  notices.length = 0;
  await staleSession.prompt("/swarm web stop");
  await staleSession.waitForIdle();
  assert.match(notices.join("\n"), /not running/i);
});
