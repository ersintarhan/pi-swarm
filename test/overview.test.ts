import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
  truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board, type Member } from "../board.ts";
import { buildOverview, overviewDir, overviewWorkers, writeOverview } from "../overview.ts";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-overview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function member(name: string): Member {
  return {
    name, brief: `Task for ${name}\nRAW BRIEF`, state: "waiting", stage: "waiting", started: 1,
    cursor: 0, model: "PRIVATE MODEL", level: "off", cwd: "/PRIVATE/CWD", activity: "PRIVATE ACTIVITY",
  };
}

function team(...names: string[]) {
  const b = new Board();
  b.record({ type: "start", title: "修复布局", goal: "修复布局并验证" });
  for (const name of ["coordinator", "monitor", "narrator", ...names]) b.update(member(name));
  return b;
}

test("public projection cites reported states, never private messages, raw reports, activity or errors", () => {
  const board = team("dev_x", "dev-x", "qa", "retired");
  board.update({ ...member("retired"), state: "killed" });
  board.update({ ...member("qa"), stage: "done", error: "PRIVATE ERROR" });
  board.history.set("dev-x", [{ role: "user", content: "PRIVATE HISTORY", timestamp: 1 }]);
  board.post("dev_x", "缺少字体\nRAW PAYLOAD", "blocked");
  board.post("dev-x", "修复完成", "done");
  board.post("dev-x", "附加说明");
  const { plan, view } = buildOverview(board, { now: 2 });
  assert.deepEqual(plan.goal, { title: "修复布局", line: "修复布局并验证" });
  assert.equal(plan.tasks.qa, "Task for qa");
  assert.equal(plan.threads.length, 1);
  assert.equal(view.now.retired, "Retired");
  assert.equal(view.as_of_seq, 3);
  assert.equal(view.workstreams.length, 3);
  assert.equal(new Set(view.threads[0].workstreams).size, 3);
  assert.deepEqual(view.attention[0].refs, [{ member: "dev_x" }, { seq: 1 }]);
  assert.equal(view.attention[0].why, "缺少字体");
  assert.ok(view.workstreams.find((s) => s.state === "done")?.refs.some((r) => r.seq === 2));
  assert.match(view.running_summary, /1\/3 done/);
  assert.doesNotMatch(JSON.stringify({ plan, view }), /PRIVATE|RAW/);
  board.post("dev_x", "修复请验收", "review");
  assert.deepEqual(buildOverview(board).plan, plan);
  board.update({ ...member("qa"), state: "paused", error: "PRIVATE ERROR" });
  const next = buildOverview(board).view;
  assert.deepEqual(next.attention.map((a) => a.kind), ["failure", "review"]);
  assert.doesNotMatch(JSON.stringify(next), /PRIVATE/);
});

test("outcome groups cover all live work; narration expires on the next public post", () => {
  const board = team("qa", "dev");
  board.plan = {
    goal: { title: "Goal", line: "Outcome" }, tasks: { dev: "Fix", qa: "Audit" },
    threads: [
      { id: "t-audit", title: "Audit", goal: "Verify", tasks: ["qa"] },
      { id: "t-layout", title: "Layout", goal: "Fix", tasks: ["dev"] },
    ],
  };
  board.post("qa", "Checked", "done");
  board.post("dev", "Waiting on resources", "blocked");
  board.narration = { as_of_seq: 2, running_summary: "Pending resources" };
  const { plan, view } = buildOverview(board);
  assert.deepEqual(plan, board.plan);
  assert.equal(view.running_summary, "Pending resources");
  assert.equal(view.threads[0].id, "t-layout");
  assert.deepEqual(view.threads[0].attention, [view.attention[0].id]);
  board.update(member("extra"));
  board.post("dev", "Resources arrived", "working");
  const next = buildOverview(board, { now: 2 }).view;
  assert.notEqual(next.running_summary, view.running_summary);
  assert.equal(next.attention.length, 0);
  assert.equal(next.threads.flatMap((t) => t.workstreams).length, 3);
});

test("staleness uses public activity, not status guesses, and stops after completion", () => {
  const board = team("dev");
  board.post("dev", "Started", "working");
  board.posts[0].time = 2;
  const snapshot = () => buildOverview(board, { now: 102, staleMs: 100 }).view;
  assert.equal(snapshot().workstreams[0].stale, true);
  assert.equal(snapshot().attention[0].kind, "stuck");
  board.record({ type: "complete" });
  assert.equal(snapshot().completed, true);
  assert.equal(snapshot().attention.length, 0);
  assert.equal(snapshot().workstreams[0].state, "active");
  board.record({ type: "resume" });
  board.post("dev", "Reported", "done");
  board.posts[1].time = 100;
  assert.equal(snapshot().workstreams[0].state, "done");
  board.update({ ...member("dev"), started: 101, state: "working" });
  assert.equal(snapshot().workstreams[0].state, "active");
});

test("reused workers need fresh evidence, but handoff mentions and follow-up questions retain progress", () => {
  const board = team("dev", "qa");
  board.post("dev", "Previous delivery", "done");
  board.post("qa", "Previous blocker", "blocked");
  board.post("coordinator", "@dev delivered; @qa documented risk", "done", "final");
  board.record({ type: "complete" });
  board.record({ type: "resume" });
  const current = () => buildOverview(board).view;
  assert.match(current().running_summary, /1\/2 done/);
  assert.equal(current().attention[0].why, "Previous blocker");
  board.record({ type: "dispatch", state: "pending", goal: "Next task" });
  board.record({ type: "narration", narration: { as_of_seq: 3, running_summary: "Previous delivery" } });
  assert.equal(current().workstreams.length, 0);
  assert.doesNotMatch(current().running_summary, /Previous delivery/);
  board.post("coordinator", "@dev second delivery", undefined, "brief");
  board.post("dev", "Delivered again", "done");
  board.post("coordinator", "@qa verify @dev", undefined, "brief");
  assert.match(current().running_summary, /1\/2 done/);
  assert.equal(current().attention.length, 0);
  board.post("qa", "Verified", "done");
  board.post("coordinator", "@dev another change");
  const next = current();
  assert.match(next.running_summary, /1\/2 done/);
  const reused = next.workstreams.find((w) => w.owners[0] === "dev")!;
  assert.equal(reused.title, "another change");
  assert.equal(reused.state, "queued");
  assert.deepEqual(reused.refs, [{ member: "dev" }, { seq: 8 }]);
  board.record({ type: "dispatch", state: "pending", goal: "New goal" });
  board.post("coordinator", "@qa audit");
  assert.deepEqual(overviewWorkers(board).map((w) => w.name), ["qa"]);
  assert.deepEqual(buildOverview(board).plan.tasks, { qa: "audit" });
  assert.equal(board.posts[0].body, "Previous delivery");
});

test("coordinator reminders preserve reports and closing a follow-up can cite the original delivery", () => {
  const board = team("chain", "qa");
  board.post("coordinator", "@chain Inspect", undefined, "brief");
  board.post("chain", "Inspected", "done");
  board.post("qa", "Verified", "done");
  board.post("coordinator", "Thanks @qa");
  board.post("coordinator", "@all Keep going");
  const current = () => buildOverview(board).view;
  assert.equal(current().running_summary, "2/2 done");

  board.post("coordinator", "@chain Implement");
  board.post("chain", "Read-only", "blocked");
  board.post("coordinator", "@all Send updates");
  assert.equal(current().now.chain, "blocked");
  board.post("coordinator", "@chain Inspection #2 accepted, stand by. @qa Thanks.");
  board.post("coordinator", "@all Keep going");
  board.record({ type: "complete" });
  const view = current();
  assert.equal(view.running_summary, "Completed · 2/2 done");
  assert.equal(view.threads[0].now, "2/2 done");
  assert.equal(view.workstreams[0].title, "Inspect");
  assert.deepEqual(view.workstreams[0].refs, [{ member: "chain" }, { seq: 2 }]);
});

test("closing the board does not turn an unresolved blocker into a delivery", () => {
  const board = team("dev", "qa");
  board.post("dev", "First delivery", "done");
  board.post("qa", "Verified", "done");
  board.post("coordinator", "@dev Follow up");
  board.post("dev", "Missing input", "blocked");
  board.post("coordinator", "@dev See #2 and #10");
  board.post("coordinator", "@all Stand by");
  board.record({ type: "complete" });
  const { view } = buildOverview(board);
  assert.equal(view.running_summary, "Completed · 1/2 done · 1 blocked");
  assert.equal(view.attention[0].why, "Missing input");
});

const png = Buffer.from("89504e470d0a1a0a", "hex");

test("reel requires worker lines and allowed, existing, small, real image paths", (t) => {
  const root = temp(t);
  const dir = join(root, "shots");
  mkdirSync(dir);
  const outside = join(root, "outside.png");
  writeFileSync(outside, png);
  symlinkSync(outside, join(dir, "escape.png"));
  writeFileSync(join(dir, "fake.png"), "not a png");
  writeFileSync(join(dir, "big.png"), png);
  truncateSync(join(dir, "big.png"), 8 * 1024 * 1024 + 1);
  const valid = join(dir, "before frame.png");
  writeFileSync(valid, png);
  const board = team("dev");
  const line = (path: string) => `Screenshot: ${path} | caption`;
  for (const role of ["coordinator", "monitor"]) board.post(role, line(valid));
  board.apply({ type: "post", post: { id: 3, time: 1, author: "narrator", body: line(valid), to: [] } });
  const bad = [outside, "relative.png", ...["escape.png", "fake.png", "big.png", "missing.jpg"].map((n) => join(dir, n))];
  board.post("dev", [...bad.map(line), `inline ${line(valid)}`, `Screenshot: ${valid}`].join("\n"));
  const frames = () => buildOverview(board, { imageRoots: [dir] }).view.reel.frames;
  assert.deepEqual(frames(), []);
  board.post("dev", `Tested\n${line(valid)}`);
  assert.deepEqual(buildOverview(board).view.reel.frames, []);
  assert.deepEqual(frames(), [{ seq: 5, path: valid, caption: "caption" }]);
  for (let i = 0; i < 25; i++) {
    const path = join(dir, `${i}.png`);
    writeFileSync(path, png);
    board.post("dev", line(path));
  }
  board.post("dev", `Screenshot: ${join(dir, "23.png")} | ${"图".repeat(100)}`);
  const reel = frames();
  assert.equal(reel.length, 24);
  assert.equal(new Set(reel.map((f) => f.path)).size, 24);
  assert.equal(reel[0].seq, 7);
  assert.equal(reel.at(-1)?.seq, 31);
  assert.equal(reel.at(-1)?.caption.length, 80);
  board.record({ type: "dispatch", state: "pending", goal: "Next" });
  assert.deepEqual(frames(), []);
});

test("atomic exports stay private and isolated across sessions, swarm IDs and failed writes", (t) => {
  const root = temp(t);
  const board = team("dev");
  const first = buildOverview(board);
  const dir = writeOverview(root, "session", "run", first);
  assert.equal(dir, overviewDir(root, "session", "run"));
  for (const [session, run] of [["session", "other"], ["other", "run"], ["../", "../../escape"]]) {
    const other = writeOverview(root, session, run, first);
    assert.notEqual(other, dir);
    assert.ok(other.startsWith(root));
  }
  assert.throws(() => overviewDir("relative", "a", "b"));
  const view = join(dir, "view.json");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(view).mode & 0o777, 0o600);
  const inode = statSync(view).ino;
  const plan = join(dir, "plan.json");
  const planInode = statSync(plan).ino;
  board.post("dev", "Fixed", "done");
  const second = buildOverview(board);
  writeOverview(root, "session", "run", second);
  assert.notEqual(statSync(view).ino, inode);
  assert.deepEqual(JSON.parse(readFileSync(view, "utf8")), second.view);
  assert.equal(statSync(plan).ino, planInode);
  assert.deepEqual(JSON.parse(readFileSync(plan, "utf8")), second.plan);
  rmSync(view);
  mkdirSync(view);
  assert.throws(() => writeOverview(root, "session", "run", second));
  assert.deepEqual(readdirSync(dir).sort(), ["plan.json", "view.json"]);
  symlinkSync(dir, join(root, "link"));
  assert.throws(() => writeOverview(root, "link", "bad", second));
  assert.equal(existsSync(join(dir, "bad")), false);
});
