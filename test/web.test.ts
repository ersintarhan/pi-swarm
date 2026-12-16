import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Board } from "../board.ts";
import { buildOverview } from "../overview.ts";
import { startWeb } from "../web.ts";

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-dashboard-"));
  const board = new Board();
  board.record({ type: "start", title: "修复布局", goal: "Inspect /workspace/private/location" });
  for (const name of ["coordinator", "dev", "qa"]) {
    board.update({
      name, model: "private model", level: "off", cwd: "/private/path", stage: "waiting", state: "waiting",
      brief: "public assignment", cursor: 0, started: Date.now(), activity: "private command", error: "private provider",
    });
  }
  board.history.set("qa", [{ role: "user", content: "private message", timestamp: 0 }]);
  const source = { board, overviewDir: dir, overview: () => cached };
  const build = () => buildOverview(board, { imageRoots: [dir] });
  let cached = build();
  const server = await startWeb(source);
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function update() {
    cached = build();
    server.update();
  }
  return { board, dir, server, url: server.url, update };
}

async function subscribe(t: TestContext, url: string) {
  const response = await fetch(`${url}events`, { signal: AbortSignal.timeout(5000), headers: { Origin: new URL(url).origin } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") ?? "", /text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let buffer = "";
  return async () => {
    while (!buffer.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
    }
    const end = buffer.indexOf("\n\n");
    const event = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    assert.ok(event.startsWith("data: "));
    return JSON.parse(event.slice(6));
  };
}

test("dashboard serves only the loopback capability URL and same-origin read-only assets", async (t) => {
  const { server, url } = await setup(t);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/$/);
  assert.equal(server.port, Number(new URL(url).port));
  assert.match(server.token, /^[a-f0-9]{48}$/);
  assert.equal(url, `http://127.0.0.1:${server.port}/${server.token}/`);
  const expectedCsp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type") ?? "", /text\/html/);
  assert.equal(page.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(page.headers.get("Cache-Control"), "no-store");
  assert.equal(page.headers.get("Referrer-Policy"), "no-referrer");
  assert.match(page.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(page.headers.get("Content-Security-Policy"), expectedCsp);
  for (const [asset, mime] of [["app.js", /text\/javascript/], ["style.css", /text\/css/]] as const) {
    const res = await fetch(`${url}${asset}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type") ?? "", mime);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
    assert.equal(res.headers.get("Content-Security-Policy"), expectedCsp);
  }
  const { origin } = new URL(url);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(origin)).status, 404);
  const rootFavicon = await fetch(`${origin}/favicon.ico`);
  assert.equal(rootFavicon.status, 204);
  assert.equal(rootFavicon.headers.get("Content-Security-Policy"), expectedCsp);
  assert.equal((await fetch(`${url}favicon.ico`)).status, 204);
  assert.equal((await fetch(`${url}view.json`)).status, 404);
  assert.equal((await fetch(url, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${url}events`, { headers: { Origin: "https://example.invalid" } })).status, 403);
  const status = await new Promise((resolve, reject) => {
    get(url, { headers: { host: "localhost" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(status, 403);
});

test("initial and live SSE snapshots use only the last 80 public posts of the current task", async (t) => {
  const { board, server, url, update } = await setup(t);
  board.post("qa", "@dev old task", "done");
  board.record({ type: "dispatch", state: "pending", goal: "Inspect /workspace/private/location" });
  board.post("coordinator", "@dev fix layout");
  board.post("dev", "@coordinator Paused: private legacy error", "failed");
  board.post("dev", "@qa Inspect `C:\\private\\folder`\n$ private shell\nScreenshot: /private/image.png | caption");
  update();
  const next = await subscribe(t, url);
  const data = await next();
  assert.doesNotMatch(JSON.stringify(data), /private|old task/);
  assert.equal(data.view.as_of_seq, 4);
  assert.equal(data.members[2].stage, "waiting");
  assert.equal(data.posts.length, 3);
  assert.deepEqual(data.meta, { totalPosts: 3, shownPosts: 3, stopped: false, completed: false });
  assert.deepEqual(data.edges, [
    { from: "coordinator", to: "dev", count: 1 },
    { from: "dev", to: "coordinator", count: 1 },
    { from: "dev", to: "qa", count: 1 },
  ]);
  update(); // timestamp-only refresh must not enqueue a duplicate snapshot
  await delay(100);
  for (let i = 0; i < 81; i++) board.post("qa", `@dev 检查 ${i}`, "review");
  update();
  const latest = await next();
  assert.equal(latest.posts.length, 80);
  assert.deepEqual(latest.meta, { totalPosts: 84, shownPosts: 80, stopped: false, completed: false });
  assert.equal(latest.posts.at(-1).body, "@dev 检查 80");
  assert.deepEqual(latest.edges, [{ from: "qa", to: "dev", count: 80 }]);
  await Promise.all([server.close(), server.close()]);
  assert.equal(await next(), undefined);
});

test("frame URLs hide paths and only serve current validated image data", async (t) => {
  const { board, dir, url, update } = await setup(t);
  const path = join(dir, "private filename.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  writeFileSync(path, png);
  board.post("dev", `Screenshot: ${path} | 新布局`);
  update();
  const next = await subscribe(t, url);
  const data = await next();
  assert.doesNotMatch(JSON.stringify(data), /private|pi-dashboard/);
  const [frame] = data.view.reel.frames;
  assert.equal(frame.caption, "新布局");
  const image = url + frame.url;
  const response = await fetch(image);
  assert.equal(response.headers.get("Content-Type"), "image/png");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  writeFileSync(path, "not a PNG");
  assert.equal((await fetch(image)).status, 404);
  writeFileSync(path, png);
  truncateSync(path, 8 * 1024 * 1024 + 1);
  assert.equal((await fetch(image)).status, 404);
  const other = join(dir, "other.png");
  writeFileSync(other, png);
  rmSync(path);
  symlinkSync(other, path);
  assert.equal((await fetch(image)).status, 404);
  rmSync(path);
  writeFileSync(path, png);
  board.record({ type: "dispatch", state: "pending", goal: "Another task" });
  update();
  assert.equal((await fetch(image)).status, 404);
  assert.deepEqual((await next()).view.reel.frames, []);
});

test("snapshot includes Contract A public metadata (observer, brief/final, meta) without leaking private fields", async (t) => {
  const { board, url, update } = await setup(t);
  for (const name of ["monitor", "narrator"]) {
    board.update({
      name, model: "private model", level: "off", cwd: "/private/path", stage: "waiting", state: "waiting",
      brief: "observer assignment", cursor: 0, started: Date.now(), activity: "private command", error: "private provider",
      narrator: name === "narrator" ? true : undefined,
    });
  }
  board.post("coordinator", "@dev build mission control", undefined, "brief");
  board.post("dev", "@qa ready for check", "review");
  board.record({
    type: "post",
    post: { id: board.posts.length + 1, author: "qa", body: "@coordinator verified", time: Date.now(), to: ["coordinator"], stage: "done", brief: false, final: false },
  });
  board.post("coordinator", "All checks passed", "done", "final");
  board.record({ type: "complete" });
  update();
  const next = await subscribe(t, url);
  const completed = await next();
  assert.doesNotMatch(JSON.stringify(completed), /private/);
  const byName = new Map<string, { observer: boolean }>(completed.members.map((m: { name: string; observer: boolean }) => [m.name, m]));
  assert.equal(byName.get("coordinator")?.observer, false);
  assert.equal(byName.get("dev")?.observer, false);
  assert.equal(byName.get("qa")?.observer, false);
  assert.equal(byName.get("monitor")?.observer, true);
  assert.equal(byName.get("narrator")?.observer, true);
  assert.equal(completed.posts.length, 4);
  assert.equal(completed.posts[0].brief, true);
  assert.equal(Object.hasOwn(completed.posts[0], "final"), false);
  assert.equal(Object.hasOwn(completed.posts[1], "brief"), false);
  assert.equal(Object.hasOwn(completed.posts[1], "final"), false);
  assert.equal(Object.hasOwn(completed.posts[2], "brief"), false);
  assert.equal(Object.hasOwn(completed.posts[2], "final"), false);
  assert.equal(Object.hasOwn(completed.posts[3], "brief"), false);
  assert.equal(completed.posts[3].final, true);
  assert.deepEqual(completed.meta, { totalPosts: 4, shownPosts: 4, stopped: false, completed: true });

  update(); // timestamp-only refresh must not emit a duplicate snapshot
  await delay(100);
  board.record({ type: "resume" });
  update();
  const resumed = await next();
  assert.deepEqual(resumed.meta, { totalPosts: 4, shownPosts: 4, stopped: false, completed: false });

  board.record({ type: "finish" });
  update();
  const stopped = await next();
  assert.deepEqual(stopped.meta, { totalPosts: 4, shownPosts: 4, stopped: true, completed: false });
});

test("startWeb reuses a preferred port and token and falls back when the preferred port is occupied", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dashboard-port-"));
  const board = new Board();
  board.record({ type: "start", title: "Port Reuse", goal: "Keep port across reload" });
  board.update({
    name: "coordinator", model: "private model", level: "off", cwd: "/private/path", stage: "waiting", state: "waiting",
    brief: "", cursor: 0, started: Date.now(), activity: "",
  });
  board.post("coordinator", "@dev check port reuse");
  const source = { board, overviewDir: dir, overview: () => buildOverview(board, { imageRoots: [dir] }) };
  const servers: Array<{ close(): Promise<void> }> = [];
  t.after(async () => {
    await Promise.all(servers.map((s) => s.close()));
    rmSync(dir, { recursive: true, force: true });
  });

  const first = await startWeb(source);
  servers.push(first);
  const { port: preferredPort, token: preferredToken, url: firstUrl } = first;
  assert.ok(Number.isInteger(preferredPort) && preferredPort > 0);
  assert.match(preferredToken, /^[a-f0-9]{48}$/);

  await first.close();
  await assert.rejects(fetch(firstUrl));

  // Preferred port is now free: must rebind the exact same port, token, and URL.
  const reused = await startWeb(source, { port: preferredPort, token: preferredToken });
  servers.push(reused);
  assert.equal(reused.port, preferredPort);
  assert.equal(reused.token, preferredToken);
  assert.equal(reused.url, firstUrl);
  assert.equal((await fetch(reused.url)).status, 200);
  const nextReused = await subscribe(t, reused.url);
  const reusedSnapshot = await nextReused();
  assert.equal(reusedSnapshot.posts.at(-1).body, "@dev check port reuse");

  // While `reused` still occupies preferredPort, requesting preferredPort must cleanly fall back to a new port.
  const fallback = await startWeb(source, { port: preferredPort, token: preferredToken });
  servers.push(fallback);
  assert.notEqual(fallback.port, preferredPort);
  assert.equal(fallback.token, preferredToken);
  assert.equal(fallback.url, `http://127.0.0.1:${fallback.port}/${preferredToken}/`);
  assert.equal((await fetch(fallback.url)).status, 200);
  assert.equal((await fetch(reused.url)).status, 200);
  const nextFallback = await subscribe(t, fallback.url);
  const fallbackSnapshot = await nextFallback();
  assert.equal(fallbackSnapshot.posts.at(-1).body, "@dev check port reuse");

  // Invalid or weak port/token values gracefully fall back to ephemeral port and generated 192-bit hex token.
  for (const weakToken of ["a", "short-token", "../bad/token", "A".repeat(48), "g".repeat(48)]) {
    const sanitized = await startWeb(source, { port: 0, token: weakToken });
    servers.push(sanitized);
    assert.ok(sanitized.port > 0);
    assert.notEqual(sanitized.token, weakToken);
    assert.match(sanitized.token, /^[a-f0-9]{48}$/);
    assert.equal((await fetch(sanitized.url)).status, 200);
  }
});
