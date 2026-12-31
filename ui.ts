import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  getCapabilities,
  isKeyRelease,
  isKeyRepeat,
  parseKey,
  truncateToWidth as clip,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { AgentDetail } from "./agent-detail.ts";
import { beeColor, beeFrameMs, beeImage } from "./bees.ts";
import { observer, type Member, type Post } from "./board.ts";
import type { OverviewView } from "./overview.ts";
import type { Swarm } from "./swarm.ts";

export const clean = (s: string) => s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
const flat = (s: string) => clean(s).replace(/\s+/g, " ");
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));
const age = (time: number) => {
  const s = Math.floor((Date.now() - time) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
};
const clock = (p: Post) => new Date(p.time).toTimeString().slice(0, 8);
const fit = (s: string, w: number) => clip(s, Math.max(1, w), "…", true);
const windowStart = (selected: number, length: number, height: number) =>
  clamp(selected - Math.floor(height / 2), length - height);

export function trayMembers(s: Swarm) {
  return s.board.roster.filter((m) => m.name !== "coordinator" && m.state === "working");
}

export function tray(s: Swarm, theme: Theme, width: number, selected: number, dismissed: boolean) {
  const { board: b } = s;
  if (!s.active) return [];
  const muted = (v: string) => theme.fg("muted", v);
  const key = (v: string) => theme.fg("accent", v);
  const dot = (i: number) => (i === selected ? key("> ") : "  ") + theme.fg(b.completed ? "success" : "warning", "● ");
  const rows: string[] = [];
  const post = b.posts.length > b.taskAfter ? b.posts.at(-1) : undefined;
  if (!dismissed) {
    const title = (limit: number) => `${dot(0)}Swarm(${clip(flat(b.title), limit, "…")})  `;
    const latest = post ? `${post.author}: ${flat(post.body)}` : "Waiting for posts…";
    const summary = b.completed ? "Done" : latest;
    const hints =
      muted(` · ${b.posts.length} posts · `) +
      key("alt+s") +
      muted(" board") +
      (width >= 76 && s.ctx.isIdle() ? muted(" · ") + key("alt+x") + muted(" dismiss") : "");
    if (b.completed) {
      const compact = width >= 36 ? `${b.posts.length} posts` : String(b.posts.length);
      const suffix = `Done${width >= 58 ? hints : muted(` · ${compact} · `) + key("alt+s")}`;
      const room = width - visibleWidth(suffix + title(0));
      rows.push(title(Math.max(0, room)) + suffix);
    } else if (width < 58) {
      const action = muted(` · ${b.posts.length} · `) + key("alt+s");
      rows.push(clip(title(Math.max(8, Math.floor(width * 0.32))) + muted(summary), Math.max(1, width - visibleWidth(action))) + action);
    } else {
      const prefix = title(Math.max(8, Math.floor(width * 0.32)));
      rows.push(prefix + muted(clip(summary, width - visibleWidth(prefix + hints))) + hints);
    }
  }
  const workers = trayMembers(s);
  const start = windowStart(selected - 1, workers.length, 2);
  for (const [i, m] of workers.slice(start, start + 2).entries()) {
    rows.push(
      dot(i + start + 1) +
        `Agent(worker: Swarm Worker (${m.name}))  ` +
        muted(flat(m.activity)) +
        muted(` · ${Math.floor((Date.now() - (s.since?.get(m.name) ?? m.started)) / 1000)}s`),
    );
  }
  if (workers.length > 2) rows.push(muted(`  ${start ? "↕" : "↓"} ${workers.length - 2} more`));
  return rows.map((r) => clip(r, width));
}

type Pane = "Roster" | "Posts" | "Message";
const movement: Record<string, number> = {
  j: 1,
  down: 1,
  k: -1,
  up: -1,
  G: Infinity,
  "shift+g": Infinity,
  end: Infinity,
  g: -Infinity,
  home: -Infinity,
  pageUp: -10,
  pageDown: 10,
};
const memberModel = (m: Member) =>
  `${flat(m.model.slice(m.model.indexOf("/") + 1))} (${m.level.replace(/^\w/, (c) => c.toUpperCase())})`;
/** The first text that fits, or the last one. */
const firstFit = (texts: string[], width: number) => texts.find((text) => visibleWidth(text) <= width) ?? texts.at(-1)!;
const cardColumns = (width: number) => Math.floor(width / 27);

type Workstream = OverviewView["workstreams"][number];
const taskStage = {
  failed: [0, "error", "failed"],
  blocked: [1, "error", "blocked"],
  stale: [2, "warning", "stale"],
  review: [3, "accent", "in review"],
  active: [4, "warning", "working"],
  queued: [5, "muted", "waiting"],
  done: [6, "success", "done"],
} as const;
const stageOf = (work: Workstream) => taskStage[work.stale ? "stale" : work.state];
const priority = (a: Workstream, b: Workstream) => stageOf(a)[0] - stageOf(b)[0];
const doneCount = (work: Workstream[]) => work.filter((item) => item.state === "done").length;

type Group = { title: string; items: Workstream[] };
function progressRows(t: Theme, w: number, groups: Group[], attention: OverviewView["attention"]) {
  const dim = (text: string) => t.fg("muted", text);
  // Four cells for indent and dot, six for gaps. Keep the status visible even on narrow screens.
  const largest = Math.max(8, ...groups.map((group) => group.items.length));
  const fraction = 2 * String(largest).length + 1;
  const room = w - 10 - fraction;
  const blocks = Math.min(largest, room - 8 - 19);
  const statusWidth = attention.length ? 36 : 25;
  const titleWidth = Math.max(8, Math.min(28, room - blocks - statusWidth));
  return groups.map(({ title, items }) => {
    const lead = items[0];
    const [, color, label] = stageOf(lead);
    const dot = t.fg(color, "●");
    const name = fit(flat(title || lead.title), titleWidth);
    const bar = fit(items.map((item) => t.fg(stageOf(item)[1], "■")).join(""), blocks);
    const score = dim(`${doneCount(items)}/${items.length}`.padEnd(fraction));
    const prefix = `  ${dot} ${name}  ${bar}  ${score}  `;
    if (title && lead.state === "done") return prefix + dim(label);

    const owner = lead.owners[0];
    const issue = attention.find((ask) => ask.refs.some((ref) => ref.member === owner));
    const seq = issue?.refs.find((ref) => ref.seq)?.seq;
    const status = ` ${label}` + (seq ? ` #${seq}` : "");
    const member = clip(flat(owner), w - visibleWidth(prefix + status), "…");
    const row = prefix + t.fg("accent", member) + dim(status);
    if (!issue?.why || issue.why === lead.state || w - visibleWidth(row) < 6) return row;
    return row + dim(` · ${flat(issue.why)}`);
  });
}

function screenshotRow(t: Theme, w: number, reel: OverviewView["reel"]) {
  const frames = reel.frames.slice(-2);
  const prefix = "  Screenshots  ";
  const arrow = " → ";
  const cell = Math.floor((w - visibleWidth(prefix) - (frames.length - 1) * visibleWidth(arrow)) / frames.length);
  const shots = frames.map(({ seq, caption }) => clip(`#${seq} ${flat(caption)}`, cell, "…"));
  return t.fg("muted", prefix) + shots.join(t.fg("muted", arrow));
}

function overviewRows(s: Swarm, t: Theme, w: number, budget: number) {
  const { view } = s.overview();
  const { goal, workstreams, threads, attention, reel } = view;
  if (!workstreams.length) return [];
  const dim = (text: string) => t.fg("muted", text);
  const total = `${doneCount(workstreams)} of ${workstreams.length} tasks done`;
  let heading = t.bold("Overview") + dim(` · ${total}`);
  for (const state of ["blocked", "failed"] as const) {
    const count = workstreams.filter((item) => item.state === state).length;
    if (count) heading += t.fg(taskStage[state][1], ` · ${count} ${state}`);
  }
  const line = goal.line && goal.line !== goal.title ? dim(`  ${flat(goal.line)}`) : "";
  const rows = [heading, `  ${t.bold(flat(goal.title))}${line}`];

  // Lead each outcome with its most urgent task. Without a plan keep the task list.
  const groups = s.board.plan
    ? threads.map((thread) => ({
        title: thread.title,
        items: workstreams.filter((work) => thread.workstreams.includes(work.id)).sort(priority),
      }))
    : workstreams.map((work) => ({ title: "", items: [work] }));
  // Promote issues, keeping the existing thread or roster order otherwise.
  const urgency = (item: Workstream) => Math.min(stageOf(item)[0], taskStage.active[0]);
  groups.sort((a, b) => urgency(a.items[0]) - urgency(b.items[0]));
  rows.push(...progressRows(t, w, groups.slice(0, Math.min(6, budget - rows.length)), attention));
  if (rows.length < budget && s.board.narration?.as_of_seq === view.as_of_seq && !view.completed)
    rows.push(`  ${flat(view.running_summary)}`);
  if (rows.length < budget && reel.frames.length) rows.push(screenshotRow(t, w, reel));
  return rows;
}

export class BoardView {
  focused = false;
  pane: Pane = "Posts";
  zoom = false;
  follow = true;
  showMessage: boolean;
  details = false;
  showKilled = false;
  filter?: string;
  private conversation?: AgentDetail;
  private member = "coordinator";
  private rosterColumns = 1;
  private postId = 0;
  private expanded = new Set<number>();
  private scroll = 0;
  private messageMax = 0;
  private cache?: { post: Post; width: number; lines: readonly string[] };
  private swarm: Swarm;
  private theme: Theme;
  private close: () => void;
  private rows: () => number;
  private refresh: () => void;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    swarm: Swarm,
    theme: Theme,
    rows: () => number,
    refresh: () => void,
    close: () => void,
    conversation?: string,
    showMessage = false,
  ) {
    this.swarm = swarm;
    this.theme = theme;
    this.rows = rows;
    this.refresh = refresh;
    this.close = close;
    this.showMessage = showMessage;
    if (conversation) this.openConversation(conversation);
    let last = Date.now();
    this.timer = setInterval(() => {
      const working = this.swarm.board.roster.some((m) => m.state === "working");
      const bees = working && !this.conversation && !this.swarm.board.completed && getCapabilities().images === "kitty";
      // Without working members only the age of posts changes. Changes on the board ask for a frame themselves.
      const wait = bees ? 0 : working ? 1000 : 10_000;
      if (Date.now() - last < wait) return;
      last = Date.now();
      refresh();
    }, beeFrameMs);
    this.timer.unref();
  }

  invalidate() {
    this.cache = undefined;
  }
  dispose() {
    clearInterval(this.timer);
  }

  private get panes(): Pane[] {
    return this.showMessage ? ["Roster", "Posts", "Message"] : ["Roster", "Posts"];
  }
  /** Killed members stay on the board for their history, but hidden here unless asked for, and then last. */
  private get roster() {
    const all = this.swarm.board.roster;
    const live = all.filter((m) => m.state !== "killed");
    return this.showKilled ? [...live, ...all.filter((m) => m.state === "killed")] : live;
  }
  private get feed() {
    return this.swarm.board.feed(this.filter);
  }
  private get selected() {
    const posts = this.feed;
    return this.follow ? posts.at(-1) : (posts.find((p) => p.id === this.postId) ?? posts[0]);
  }

  private movePost(n: number) {
    const posts = this.feed;
    const i = posts.findIndex((p) => p.id === this.selected?.id);
    this.postId = posts[clamp(i + n, posts.length - 1)]?.id ?? 0;
    this.follow = false;
    this.scroll = 0;
  }

  private moveMember(key: string | undefined, delta: number) {
    const roster = this.roster;
    const selected = roster.findIndex((m) => m.name === this.member);
    const i = Math.max(0, selected);
    const cols = this.rosterColumns;
    const row = Math.floor(i / cols);
    let next = i;
    if (key === "left" || key === "right") {
      const neighbor = i + (key === "left" ? -1 : 1);
      if (Math.floor(neighbor / cols) === row && neighbor < roster.length) next = neighbor;
    } else if (key === "up" || key === "down") {
      const targetRow = row + delta;
      if (targetRow >= 0 && targetRow * cols < roster.length) next = Math.min(i + delta * cols, roster.length - 1);
    } else next = clamp(selected + delta, roster.length - 1);
    this.member = roster[next]?.name ?? "coordinator";
  }

  private openConversation(name: string) {
    this.conversation = new AgentDetail(this.swarm, this.theme, name, this.refresh, () => {
      this.conversation = undefined;
      this.refresh();
    }, this.close);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.focused || event.type !== "wheel" || !event.wheelDelta || this.conversation) return;
    const delta = Math.sign(event.wheelDelta);
    if (this.pane === "Roster") this.moveMember(undefined, delta);
    else if (this.pane === "Posts") this.movePost(delta);
    else return;
    return { handled: true };
  }

  handleInput(data: string) {
    if (this.conversation) return this.conversation.handleInput(data);
    if (isKeyRelease(data)) return;
    const key = parseKey(data);
    if (isKeyRepeat(data) && key === "enter") return;
    const selected = this.selected;
    const target = this.pane === "Roster" ? this.member : selected?.author;
    const delta = movement[key ?? ""] ?? 0;
    if (key === "q" || key === "ctrl+c") return this.close();
    if (key === "escape") {
      if (this.zoom) this.zoom = false;
      else if (this.pane === "Message") this.pane = "Posts";
      else if (this.details) this.details = false;
      else if (this.filter) this.filter = undefined;
      else return this.close();
    } else if (key === "tab" || key === "shift+tab") {
      const panes = this.panes;
      this.pane = panes[(panes.indexOf(this.pane) + (key === "tab" ? 1 : panes.length - 1)) % panes.length];
    } else if (key === "z") this.zoom = !this.zoom;
    else if (key === "x") this.showKilled = !this.showKilled;
    else if (key === "f") {
      this.postId = selected?.id ?? 0;
      this.follow = !this.follow;
      this.scroll = 0;
    } else if (key === "p") {
      this.filter = this.filter ? undefined : target;
      this.scroll = 0;
    } else if (key === "o" && target) {
      this.openConversation(target);
    } else if (key === "enter" || key === "return") {
      if (this.pane === "Roster") this.details = !this.details;
      else {
        this.showMessage = !this.showMessage;
        this.pane = "Posts";
        this.zoom = false;
      }
    } else if (key === "space" && selected) {
      if (!this.expanded.delete(selected.id)) this.expanded.add(selected.id);
    } else if (key === "[" || key === "]") this.movePost(key === "[" ? -1 : 1);
    else if (this.pane === "Roster" && (delta || key === "left" || key === "right")) this.moveMember(key, delta);
    else if (delta) {
      if (this.pane === "Message") {
        this.scroll = clamp(this.scroll + delta, this.messageMax);
        if (this.scroll) this.follow = false;
      } else this.movePost(delta);
    }
    this.refresh();
  }

  private rosterRows(roster: Member[], w: number, budget: number, sameModel: boolean, pose: (m: Member) => number) {
    const t = this.theme;
    const accent = (s: string) => t.fg("mdLink", s);
    const muted = (s: string) => t.fg("muted", s);
    const detail = this.details ? Math.min(3, budget - 1) : 0;
    const cards = getCapabilities().images === "kitty" && w >= 54 && budget - detail >= 3;
    const maxCols = cards ? cardColumns(w) : 1;
    // Keep the minimum number of bands without leaving a mostly empty last band.
    const count = Math.max(1, roster.length);
    const cols = Math.ceil(count / Math.ceil(count / maxCols));
    this.rosterColumns = cols;
    const height = cards ? 3 : 1;
    const cell = Math.floor(w / cols);
    const selected = roster.findIndex((m) => m.name === this.member);
    const bands = Math.floor((budget - detail) / height);
    const start = cols * windowStart(Math.floor(selected / cols), Math.ceil(roster.length / cols), bands);
    const latest = this.swarm.board.posted;
    const body: string[] = [];
    const workerColors = [1, 2, 4, 5];
    // Count hidden members too, so a bee keeps its color when another one is killed.
    const workers = this.swarm.board.roster.filter((m) => m.name !== "coordinator" && !observer(m.name));
    const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));
    const nameColumns = Math.max(0, ...roster.map((m) => visibleWidth(m.name)));
    const images: Parameters<typeof beeImage>[0][] = [];
    for (const [i, m] of roster.slice(start, start + bands * cols).entries()) {
      const leader = m.name === "coordinator";
      const active = this.pane === "Roster" && m.name === this.member;
      const colorIndex = leader ? 0 : observer(m.name) ? 3 : workerColors[workers.indexOf(m) % workerColors.length];
      const name = t.style(m.name + (leader && cards ? " ♛" : ""), {
        fg: cards ? beeColor(colorIndex, t) : undefined,
        bold: cards || active,
        underline: active,
      });
      const status = {
        working: t.fg("success", "● working"),
        paused: t.fg("warning", "! paused"),
        killed: muted("× killed"),
        waiting: muted("○ waiting"),
      }[m.state];
      const time = latest.get(m.name);
      const posted = time === undefined ? "" : `posted ${age(time)}`;
      const model = sameModel ? "" : memberModel(m);
      const mark = active ? accent("> ") : "  ";
      if (cards) {
        const band = Math.floor(i / cols);
        if (m.state !== "killed")
          (images[band] ??= []).push({ col: (i % cols) * cell + 2, color: colorIndex, pose: pose(m), sleeping: m.state === "waiting" });
        const room = cell - 11;
        // The model has a row of its own. Sharing it with the last post cut the model off.
        const short = time === undefined ? "" : ` ✉ ${age(time).replace("just ", "").replace(" ago", "")}`;
        const seen = posted && firstFit([` · ${posted}`, short], room - visibleWidth(status));
        const brief = model.replace(/^claude-/, "");
        const texts = [name, status + muted(seen), muted(firstFit([model, brief, brief.replace(/ \([^)]*\)$/, "")], room))];
        for (const [row, text] of texts.entries()) {
          const at = band * height + row;
          const front = row === 0 ? mark + "       " : "         ";
          body[at] = (body[at] ?? "") + pad(front + fit(text, room), cell);
        }
      } else {
        const note = [model, posted].filter(Boolean).join(" · ");
        const icon = w >= 18 ? "🐝 " : "";
        const nameWidth = Math.max(1, Math.min(nameColumns, w - visibleWidth(mark + icon + "  " + status)));
        const label = clip(name, nameWidth, "…");
        body.push(mark + icon + pad(label, nameWidth) + "  " + status + (note ? muted(`  ${note}`) : ""));
      }
    }
    for (const [band, sprites] of images.entries())
      if (sprites) body[band * height] = beeImage(sprites, 7, height) + body[band * height];
    const member = roster[selected];
    if (member && detail) {
      const activity = flat(member.error ?? (member.activity || memberModel(member)));
      const status = member.stage === member.state ? activity : `${member.stage} · ${activity}`;
      body.push(...[`  ${flat(member.brief)}`, muted(`  ${flat(member.cwd)}`), muted(`  ${status}`)].slice(0, detail));
    }
    return body;
  }

  render(width: number): string[] {
    const h = Math.max(1, this.rows());
    const margin = width >= 68 ? 1 : 0;
    const w = Math.max(1, width - 2 * margin);
    const t = this.theme;
    const accent = (s: string) => t.fg("mdLink", s);
    const dim = (s: string) => t.fg("muted", s);
    const bold = (s: string) => t.bold(s);
    const rule = t.fg("dim", "─".repeat(w));
    const finish = (lines: string[]) => lines.slice(0, h).map((l) => fit(" ".repeat(margin) + fit(l, w), width));
    if (this.conversation) return finish(this.conversation.render(w, h));
    const { board: b } = this.swarm;
    const roster = this.roster;
    if (!roster.some((m) => m.name === this.member)) this.member = "coordinator"; // The selected one was killed.
    const killed = b.roster.filter((m) => m.state === "killed").length;
    const posts = this.feed;
    const post = this.selected;
    if (post && this.follow && this.postId !== post.id) {
      this.postId = post.id;
      this.scroll = 0;
    }
    const index = posts.findIndex((p) => p.id === post?.id);
    const panes = this.zoom || h < (this.showMessage ? 13 : 11) ? [this.pane] : this.panes;
    const wingFrame = 1 + Math.floor(Date.now() / beeFrameMs) % 2;
    const pose = (m: Member) => !b.completed && m.state === "working" ? wingFrame : 0;
    const leader = roster.find((m) => m.name === "coordinator");
    const kitty = getCapabilities().images === "kitty";
    const banner = kitty && !this.zoom && w >= 68 &&
      h >= (this.showMessage ? 24 : 20) + 3 * Math.max(0, Math.ceil(roster.length / cardColumns(w)) - 1);
    const heading = (banner ? "" : "🐝 ") + accent(bold("Swarm board"));
    const follow = t.fg(this.follow ? "success" : "muted", `[follow: ${this.follow ? "on" : "off"}]`);
    const meta = ` · ${b.posts.length} posts · ${follow}`;
    const titleWidth = w - visibleWidth(heading + meta) - (banner ? 15 : 0);
    const title = titleWidth > 5 ? bold(` "${clip(flat(b.title), titleWidth - 3)}"`) : "";
    const caption = heading + title + (titleWidth >= 0 ? meta : w >= 26 ? ` · ${follow}` : "");
    const lines = h < 4 ? [] : banner ? [
      "",
      beeImage([{ col: 1, color: 0, pose: leader ? pose(leader) : 0, sleeping: leader?.state === "waiting" }], 13, 5),
      `               ${caption}`,
      "",
      "",
      "",
    ] : [caption];
    const hint = {
      Roster: "enter details",
      Message: "[ ] step",
      Posts: `enter ${this.showMessage ? "hide" : "message"} · space expand`,
    }[this.pane];
    const controls = w < 60
      ? ["tab", this.pane === "Message" ? "[ ]" : "↵", "↑↓", "esc", "f", "p", "o", "z"]
      : ["tab switch", hint, "↑↓ move", "p filter", "o open", "f follow", "z zoom",
        ...(killed ? [`x ${this.showKilled ? "hide" : "show"} killed`] : []), "esc back"];
    const footer = h < 7 ? [] : [
      rule,
      controls
        .map((s) => s.replace(/^\S+/, (k) => accent(bold(k))))
        .join(dim(" · ")),
    ];
    const sectionH = h < 3 ? 0 : h < 5 ? 1 : 2;
    const reservePosts = Math.min(4, Math.max(1, posts.length)) + Number(this.showMessage);
    const taskRoom = h - lines.length - footer.length - sectionH * panes.length - reservePosts -
      (kitty && w >= 54 ? 3 * Math.ceil(roster.length / cardColumns(w)) : roster.length) - (this.details ? 3 : 0);
    if (w >= 54 && taskRoom >= 3 && panes.includes("Roster") && panes.includes("Posts") && b.tasks.length) {
      const overview = overviewRows(this.swarm, t, w, taskRoom - 1);
      if (overview.length) lines.push(rule, ...overview);
    }
    const room = Math.max(1, h - lines.length - footer.length - sectionH * panes.length);
    const section = (pane: Pane, note: string, body: string[]) => {
      if (sectionH === 2) lines.push(rule);
      if (sectionH) lines.push((this.pane === pane ? accent(bold(pane)) : bold(pane)) + dim(` · ${note}`));
      lines.push(...body);
    };
    let remaining = room;
    if (panes.includes("Roster")) {
      const sameModel = roster.length > 0 && roster.every((m) => m.model === roster[0].model && m.level === roster[0].level);
      const budget = panes.length === 1 ? room : Math.max(1, room - reservePosts);
      const body = this.rosterRows(roster, w, budget, sameModel, pose);
      section(
        "Roster",
        `${b.roster.length - killed} members, ${roster.filter((m) => m.state === "waiting").length} waiting` +
          (killed ? ` · ${killed} killed` : "") +
          (sameModel ? ` · all on ${memberModel(roster[0])}` : ""),
        body,
      );
      remaining -= body.length;
    }
    const split = panes.includes("Posts") && panes.includes("Message");
    const postH = split ? Math.max(1, Math.min(Math.max(1, posts.length), Math.floor(remaining / 2))) : remaining;
    let messageH = remaining;
    if (panes.includes("Posts")) {
      const longest = Math.min(Math.max(0, ...b.roster.map((m) => visibleWidth(m.name))), Math.floor(w / 5));
      const digits = String(posts.at(-1)?.id ?? 1).length;
      const body: string[] = [];
      let at = 0;
      for (const p of posts.slice(Math.max(0, index - postH), index + postH + 1)) {
        const focus = p === post;
        if (focus) at = body.length;
        const stamp = `${focus ? ">" : " "} #${String(p.id).padEnd(digits)}${w >= 60 ? "   " : " "}${clock(p).slice(0, 5)} `;
        const author = clip(p.author, longest, "…");
        const head = stamp + author + " ".repeat(Math.max(0, longest - visibleWidth(author)) + 1);
        const parts = flat(p.body).split(/(@[\w-]+)/g);
        const summary = parts.map((part, i) => i % 2 ? t.fg("accent", part) : focus ? part : dim(part)).join("");
        body.push((focus ? accent(bold(head)) : bold(head)) + summary);
        if (this.expanded.has(p.id))
          body.push(...wrapTextWithAnsi(clean(p.body), Math.max(1, w - 4)).map((l) => `    ${l}`));
      }
      const start = this.expanded.has(post?.id ?? 0) ? at : windowStart(at, body.length, postH);
      const visible = body.length ? body.slice(start, start + postH) : [dim("  Waiting for posts…")];
      section("Posts", `${posts.length} total${this.filter ? ` · @${this.filter}` : ""}`, visible);
      messageH -= visible.length;
    }
    if (panes.includes("Message")) {
      if (post && (this.cache?.post !== post || this.cache.width !== w)) {
        const md = new Markdown(clean(post.body), 0, 0, getMarkdownTheme());
        this.cache = { post, width: w, lines: md.render(Math.max(1, w - 2)) };
      }
      const content = post ? (this.cache?.lines ?? []) : [];
      this.messageMax = Math.max(0, content.length - messageH);
      this.scroll = clamp(this.scroll, this.messageMax);
      const range =
        content.length > messageH ? ` · lines ${this.scroll + 1}–${this.scroll + messageH} of ${content.length}` : "";
      section(
        "Message",
        post ? `#${post.id} ${post.author} · ${clock(post)}${range}` : "No selection",
        content.slice(this.scroll, this.scroll + messageH).map((l) => `  ${l}`),
      );
    }
    while (lines.length < h - footer.length) lines.push("");
    return finish([...lines, ...footer]);
  }
}
