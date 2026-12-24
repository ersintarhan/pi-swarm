import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { Board } from "../board.ts";
import { buildOverview } from "../overview.ts";
import type { Swarm } from "../swarm.ts";
import { BoardView } from "../ui.ts";

const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s, style: (s: string) => s } as unknown as Theme;

function fixture(t: TestContext, palette: Theme = theme) {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: null });
  t.after(() => setCapabilities(caps));
  const board = new Board();
  board.record({ type: "start", title: "界面", goal: "布局" });
  for (const name of ["coordinator", "monitor", "narrator", "design", "dev", "qa"])
    board.update({ name, state: "waiting", stage: "done", started: Date.now(), cursor: 0,
      brief: name, cwd: "", model: "mock/demo", level: "off", activity: "" });
  board.plan = {
    goal: { title: "修复侧栏", line: "两种尺寸" },
    tasks: { design: "设计", dev: "修复", qa: "验收" },
    threads: [
      { id: "check", title: "验收结果", goal: "验证", tasks: ["qa"] },
      { id: "layout", title: "侧栏布局", goal: "适配", tasks: ["design", "dev"] },
    ],
  };
  board.post("qa", "已验收", "done");
  board.post("design", "草图", "done");
  board.post("dev", "缺少字体", "blocked");
  board.narration = { running_summary: "等待资源", as_of_seq: 3 };
  const swarm = {
    board,
    overview() {
      const result = buildOverview(board);
      result.view.reel.frames = [
        { path: "/private/1.png", seq: 1, caption: "调整前" },
        { path: "/private/2.png", seq: 2, caption: "\x1b[2J调整后\n\u202e\x07" + "宽🐝".repeat(80) },
      ];
      return result;
    },
  } as Swarm;
  let height = 0;
  const view = new BoardView(swarm, palette, () => height, () => {}, () => {});
  t.after(() => view.dispose());
  const render = (w: number, h: number) => {
    height = h;
    const rows = view.render(w);
    assert.equal(rows.length, h);
    for (const row of rows) {
      assert.ok(visibleWidth(row) <= w);
      assert.doesNotMatch(row.replace(/\x1b\[0m/g, ""), /[\x00-\x1f\x7f-\x9f\u202e]/);
    }
    return rows.join("\n");
  };
  return { board, view, render };
}

test("Overview aligns outcome names, per-task blocks, fractions and current work", (t) => {
  const colors = {
    ...theme,
    bold: (text: string) => `[${text}]`,
    fg: (token: string, text: string) => {
      if (token === "warning") return text.replaceAll("●", "W").replaceAll("■", "w");
      if (token === "success") return text.replaceAll("●", "D").replaceAll("■", "d");
      return token === "accent" ? text.toUpperCase() : text;
    },
  } as Theme;
  const { board, render } = fixture(t, colors);
  const worker = board.members.get("qa")!;
  for (const name of ["a", "b", "c", "d", "e", "lifecycle-dev"]) board.update({ ...worker, name });
  const other = board.tasks.map((m) => m.name).filter((name) => name !== "lifecycle-dev");
  board.plan = {
    goal: { title: "Auto-reopen per-session web server on reload", line: "Isolate web servers by session." },
    tasks: Object.fromEntries(board.tasks.map((m) => [m.name, m.name])),
    threads: [
      { id: "web", title: "Per-Session Web Lifecycle & Observability", goal: "", tasks: ["lifecycle-dev"] },
      { id: "other", title: "Other", goal: "", tasks: other },
    ],
  };
  for (const name of other) board.post(name, "Ready", "done");
  board.post("lifecycle-dev", "Running", "working");
  const rows = stripVTControlCharacters(render(120, 36)).split("\n").map((row) => row.slice(1).trimEnd());
  const at = rows.indexOf("[Overview] · 8 of 9 tasks done");
  assert.ok(at >= 0);
  assert.deepEqual(rows.slice(at + 1, at + 4), [
    "  [Auto-reopen per-session web server on reload]  Isolate web servers by session.",
    "  W Per-Session Web Lifecycle &…  w         0/1  LIFECYCLE-DEV working",
    "  D Other                         dddddddd  8/8  done",
  ]);
  board.post("lifecycle-dev", "缺少字体", "blocked");
  assert.match(render(80, 36), /LIFECYCLE-DEV blocked #13 · 缺少字体/);
  assert.match(render(54, 36), /LIFECYCLE-DEV blocked #13/);
});

test("Overview keeps long names from crowding out statuses and aligns double-digit groups", (t) => {
  const { board, render } = fixture(t);
  const owner = "long-worker-name-for-the-layout";
  const task = board.members.get("design")!;
  for (const name of [owner, "a", "b", "c", "d", "e", "f", "g"]) {
    board.update({ ...task, name });
    board.post(name, "Verified", "done");
  }
  board.post("dev", "完成", "done");
  board.post(owner, "缺少字体", "blocked");
  board.plan!.threads[1].tasks = board.tasks.map((m) => m.name).filter((name) => name !== "qa");
  board.plan!.threads[1].title = "适配移动端屏幕尺寸与字体";
  for (const width of [54, 68, 80, 120]) {
    const lines = stripVTControlCharacters(render(width, 42)).split("\n").filter((row) => row.includes("■"));
    assert.equal(lines.length, 2);
    assert.match(lines[0], /■{10}  9\/10 +long.* blocked #13/);
    assert.match(lines[1], /■ +1\/1 +done/);
    const column = (row: string, part: string) => visibleWidth(row.slice(0, row.indexOf(part)));
    assert.equal(column(lines[0], "■"), column(lines[1], "■"));
    assert.equal(column(lines[0], "9/10"), column(lines[1], "1/1"));
    assert.equal(column(lines[0], "long"), column(lines[1], "done"));
  }
});

test("Overview groups real tasks, cites blockers and shows a caption-only reel", (t) => {
  const { board, render } = fixture(t);
  const overview = render(100, 32).split("Roster ·")[0];
  assert.match(overview, /2 of 3 tasks done · 1 blocked/);
  assert.match(overview, /修复侧栏  两种尺寸/);
  assert.match(overview, /● 侧栏布局 +■■ +1\/2  dev blocked #3.*缺少字体/);
  assert.match(overview, /● 验收结果 +■ +1\/1  done/);
  assert.match(overview, /等待资源/);
  assert.match(overview, /#1.*调整前.*#2.*调整后/);
  assert.doesNotMatch(overview, /monitor|narrator|private|\.png/);
  board.post("dev", "已解决", "done");
  const updated = render(100, 32).split("Roster ·")[0];
  assert.match(updated, /3 of 3 tasks done/);
  assert.doesNotMatch(updated, /blocked|缺少字体|等待资源/);
});

test("Overview excludes standby members between assignments", (t) => {
  const { board, render } = fixture(t);
  board.record({ type: "dispatch", state: "pending", goal: "测试新窗口" });
  assert.doesNotMatch(render(100, 32), /Overview/);
  board.post("coordinator", "@qa 验证新窗口");
  const overview = render(100, 32).split("Roster ·")[0];
  assert.match(overview, /0 of 1 tasks done/);
  assert.match(overview, /测试新窗口/);
  assert.doesNotMatch(overview, /blocked|侧栏布局|缺少字体|等待资源/);
});

test("Overview yields to focus and keeps blocked work ahead of less urgent rows", (t) => {
  const { view, render } = fixture(t);
  const compact = render(54, 20);
  assert.match(compact, /1 blocked[\s\S]*侧栏布局.*#3[\s\S]*Roster ·[\s\S]*Posts ·[\s\S]*> #3/);
  assert.doesNotMatch(compact, /调整后/);
  for (const width of [1, 20, 53, 54, 67, 68, 120]) {
    const screen = render(width, 30);
    if (width < 54) assert.doesNotMatch(screen, /Overview/);
    else assert.match(screen, /调整后/);
  }
  view.handleInput("z");
  assert.doesNotMatch(render(100, 32), /Overview|Roster/);
  view.handleInput("z");
  view.handleInput("\t");
  assert.match(render(100, 32), /> 🐝 coordinator/);
});

test("Roster cards keep the model visible after a member has posted", (t) => {
  const { board, view, render } = fixture(t);
  render(170, 60); // sets the height; the helper doesn't accept image sequences
  setCapabilities({ ...getCapabilities(), images: "kitty" });
  const card = { state: "working", level: "high", model: "anthropic/claude-sonnet-5-6" } as const;
  board.update({ ...board.members.get("dev")!, ...card });
  board.update({ ...board.members.get("qa")!, ...card, model: "meta/muse-ember-1.1" });
  board.posts.find((p) => p.author === "dev")!.time = Date.now() - 29 * 60_000;
  const roster = (width: number) => {
    const screen = view.render(width).join("\n").replace(/\x1b_G[^\x1b]*\x1b\\/g, "");
    return stripVTControlCharacters(screen.slice(screen.indexOf("Roster ·"), screen.indexOf("Posts ·")));
  };
  const narrow = roster(170); // 28 columns per card, as with seven members on a wide screen
  assert.match(narrow, /● working ✉ 29m/);
  assert.match(narrow, /● working ✉ now/);
  assert.match(narrow, / sonnet-5-6 \(High\)/);
  assert.match(narrow, / muse-ember-1\.1 /);
  assert.doesNotMatch(narrow, /posted|\(…|ember.*…/);
  const wide = roster(250);
  assert.match(wide, /● working · posted 29m ago/);
  assert.match(wide, /claude-sonnet-5-6 \(High\)/);
});

test("Killed members leave the Roster until x shows them, last", (t) => {
  const { board, view, render } = fixture(t);
  const text = () => stripVTControlCharacters(render(140, 36));
  const listed = () => [...text().matchAll(/🐝 ([\w-]+) +[●○!×] /g)].map((m) => m[1]);
  assert.doesNotMatch(text(), /killed/);
  view.pane = "Roster";
  view.handleInput("j");
  assert.match(text(), /> 🐝 design/);

  board.update({ ...board.members.get("design")!, state: "killed" });
  assert.match(text(), /Roster · 5 members, 5 waiting · 1 killed/);
  assert.match(text(), /x show killed/);
  assert.deepEqual(listed(), ["coordinator", "dev", "monitor", "narrator", "qa"]);
  assert.match(text(), /> 🐝 coordinator/); // The selection doesn't stay on a hidden member.
  assert.match(text(), /design +.*草图/); // Its posts stay.

  view.handleInput("x");
  assert.deepEqual(listed(), ["coordinator", "dev", "monitor", "narrator", "qa", "design"]);
  assert.match(text(), /Roster · 5 members, 5 waiting · 1 killed/);
  assert.match(text(), /x hide killed/);
  view.handleInput("G");
  assert.match(text(), /> 🐝 design +× killed/);
  view.handleInput("x");
  assert.equal(listed().includes("design"), false);
});
