import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  getCapabilities,
  isKeyRelease,
  isKeyRepeat,
  parseKey,
  truncateToWidth as clip,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { beeCard } from "./bees.ts";
import type { Member, Post } from "./board.ts";
import type { Pending, Swarm } from "./swarm.ts";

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

function messageText(m: AgentMessage) {
  if (m.role !== "assistant" && m.role !== "user" && m.role !== "toolResult") return "";
  const body =
    typeof m.content === "string"
      ? m.content
      : m.content
          .map((c) => {
            if (c.type === "text") return c.text;
            if (c.type === "toolCall") return `${c.name} ${JSON.stringify(c.arguments)}`;
            return c.type === "image" ? "[image]" : "";
          })
          .join("\n");
  if (!body) return "";
  const label = m.role === "toolResult" ? (m.isError ? "✗ " : "✓ ") + m.toolName : m.role;
  return `${label} › ${clean(body)}`;
}

export function trayMembers(s: Swarm) {
  return s.board.roster
    .filter((m) => m.name !== "coordinator" && m.state === "working")
    .sort(
      (a, b) => Number(s.pending.some((p) => p.name === b.name)) - Number(s.pending.some((p) => p.name === a.name)),
    );
}

export function tray(s: Swarm, theme: Theme, width: number, selected: number, dismissed: boolean) {
  const { board: b, pending } = s;
  if (!b.goal) return [];
  const muted = (v: string) => theme.fg("muted", v);
  const key = (v: string) => theme.fg("accent", v);
  const dot = (i: number) => (i === selected ? key("> ") : "  ") + theme.fg(b.done ? "success" : "warning", "● ");
  const rows: string[] = [];
  const post = b.posts.at(-1);
  if (!dismissed) {
    const title = `${dot(0)}Swarm(${clip(flat(b.title), Math.max(8, Math.floor(width * 0.32)))})  `;
    const latest = post ? `${post.author}: ${flat(post.body)}` : "Waiting for posts…";
    const summary = b.done ? "Done" : latest;
    const hints =
      muted(` · ${b.posts.length} posts · `) +
      key("alt+s") +
      muted(" board") +
      (width >= 76 && s.ctx.isIdle() ? muted(" · ") + key("alt+x") + muted(" dismiss") : "");
    if (width < 58) {
      const action = muted(` · ${b.posts.length} · `) + key("alt+s");
      rows.push(clip(title + muted(summary), Math.max(1, width - visibleWidth(action))) + action);
    } else rows.push(title + muted(clip(summary, width - visibleWidth(title + hints))) + hints);
  }
  const workers = trayMembers(s);
  const start = windowStart(selected - 1, workers.length, 2);
  for (const [i, m] of workers.slice(start, start + 2).entries()) {
    const request = pending.find((p) => p.name === m.name);
    rows.push(
      dot(i + start + 1) +
        `Agent(worker: Swarm Worker (${m.name}))  ` +
        (request ? theme.fg("warning", "Waiting for answer") : muted(flat(m.activity))) +
        muted(` · ${Math.floor((Date.now() - m.started) / 1000)}s`),
    );
  }
  if (workers.length > 2) rows.push(muted(`  ${start ? "↕" : "↓"} ${workers.length - 2} more`));
  if (pending.length) {
    const p = pending[0];
    rows.push(
      key("  alt+j") +
        " question" +
        muted(` · ${pending.length} pending · @${p.name}: ${flat(p.text)}`),
    );
  }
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
const stageLabels = {
  working: ["success", "● working"],
  review: ["accent", "◐ in review"],
  waiting: ["accent", "○ waiting"],
  blocked: ["warning", "! blocked"],
  failed: ["error", "× failed"],
  done: ["success", "✓ done"],
} as const;

export class BoardView {
  pane: Pane = "Posts";
  zoom = false;
  follow = true;
  showMessage = true;
  details = false;
  filter?: string;
  conversation?: string;
  private member = "coordinator";
  private postId = 0;
  private expanded = new Set<number>();
  private scroll = 0;
  private conversationScroll = Infinity;
  private conversationMax = 0;
  private messageMax = 0;
  private cache?: { post: Post; width: number; lines: readonly string[] };
  private swarm: Swarm;
  private theme: Theme;
  private close: (request?: Pending) => void;
  private rows: () => number;
  private refresh: () => void;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    swarm: Swarm,
    theme: Theme,
    rows: () => number,
    refresh: () => void,
    close: (request?: Pending) => void,
    conversation?: string,
  ) {
    this.swarm = swarm;
    this.theme = theme;
    this.rows = rows;
    this.refresh = refresh;
    this.close = close;
    this.conversation = conversation;
    this.timer = setInterval(refresh, getCapabilities().images === "kitty" ? 400 : 1000);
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

  handleInput(data: string) {
    if (isKeyRelease(data)) return;
    const key = parseKey(data);
    if (isKeyRepeat(data) && ["n", "enter"].includes(key ?? "")) return;
    const { board, pending } = this.swarm;
    const selected = this.selected;
    const target = this.pane === "Roster" ? this.member : selected?.author;
    const delta = movement[key ?? ""] ?? 0;
    if (key === "q" || key === "ctrl+c") return this.close();
    if (this.conversation) {
      const p = pending.find((p) => p.name === this.conversation);
      if (key === "escape") this.conversation = undefined;
      else if (p && key === "enter") return this.close(p);
      else if (p && key === "n") p.answer();
      else if (delta) {
        const pos = Math.min(this.conversationScroll, this.conversationMax) + delta;
        this.conversationScroll = pos >= this.conversationMax ? Infinity : Math.max(0, pos);
      }
    } else if (key === "escape") {
      if (this.zoom) this.zoom = false;
      else if (this.pane === "Message") this.pane = "Posts";
      else if (this.details) this.details = false;
      else if (this.filter) this.filter = undefined;
      else return this.close();
    } else if (key === "tab" || key === "shift+tab") {
      const panes = this.panes;
      this.pane = panes[(panes.indexOf(this.pane) + (key === "tab" ? 1 : panes.length - 1)) % panes.length];
    } else if (key === "z") this.zoom = !this.zoom;
    else if (key === "f") {
      this.postId = selected?.id ?? 0;
      this.follow = !this.follow;
      this.scroll = 0;
    } else if (key === "p") {
      this.filter = this.filter ? undefined : target;
      this.scroll = 0;
    } else if (key === "o" && target) {
      this.conversation = target;
      this.conversationScroll = Infinity;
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
    else if (delta) {
      if (this.pane === "Roster") {
        const roster = board.roster;
        const i = roster.findIndex((m) => m.name === this.member);
        this.member = roster[clamp(i + delta, roster.length - 1)]?.name ?? "coordinator";
      } else if (this.pane === "Message") {
        this.scroll = clamp(this.scroll + delta, this.messageMax);
        if (this.scroll) this.follow = false;
      } else this.movePost(delta);
    }
    this.refresh();
  }

  private transcript(w: number, h: number) {
    const { board, pending, ctx, agents } = this.swarm;
    const name = this.conversation!;
    const m = board.members.get(name);
    const p = pending.find((p) => p.name === name);
    const messages =
      name === "coordinator"
        ? ctx.sessionManager.getBranch().flatMap((e) => (e.type === "message" ? [e.message] : []))
        : (board.history.get(name) ?? []);
    const live = agents.get(name)?.state.streamingMessage;
    const log = [
      m?.brief ?? "",
      ...messages.map(messageText),
      live ? messageText(live) : "",
      m?.error ?? "",
      p ? `QUESTION\n${p.text}` : "",
    ].filter(Boolean);
    const lines = wrapTextWithAnsi(clean(log.join("\n\n")), w);
    this.conversationMax = Math.max(0, lines.length - h + 3);
    const start = Math.min(this.conversationScroll, this.conversationMax);
    const body = lines.slice(start, start + h - 3);
    while (body.length < h - 3) body.push("");
    return [
      `${this.theme.fg("accent", this.theme.bold(`Agent · @${name}`))} · ${m?.state} · ${flat(m?.model ?? "")}`,
      this.theme.fg("dim", "─".repeat(w)),
      ...body,
      this.theme.fg(
        "accent",
        (p ? "n skip · enter answer · " : "") + "↑↓ scroll · esc board · q close",
      ),
    ];
  }

  render(width: number): string[] {
    const h = Math.max(1, this.rows());
    const margin = width >= 68 ? 2 : 0;
    const w = Math.max(1, width - 2 * margin);
    const t = this.theme;
    const accent = (s: string) => t.fg("accent", s);
    const dim = (s: string) => t.fg("muted", s);
    const bold = (s: string) => t.bold(s);
    const rule = t.fg("dim", "─".repeat(w));
    const finish = (lines: string[]) => lines.slice(0, h).map((l) => fit(" ".repeat(margin) + fit(l, w), width));
    if (this.conversation) return finish(this.transcript(w, h));
    const { board: b, pending } = this.swarm;
    const roster = b.roster;
    const posts = this.feed;
    const post = this.selected;
    if (post && this.follow && this.postId !== post.id) {
      this.postId = post.id;
      this.scroll = 0;
    }
    const index = posts.findIndex((p) => p.id === post?.id);
    const kitty = getCapabilities().images === "kitty";
    const pixel = !this.zoom && width >= 60 && (h >= 35 || (kitty && h >= 28));
    const heading = (pixel ? "" : "🐝 ") + accent(bold("Swarm board"));
    const meta = ` · ${b.posts.length} posts · ${t.fg(this.follow ? "success" : "muted", `[follow: ${this.follow ? "on" : "off"}]`)}`;
    const titleWidth = w - visibleWidth(heading + meta) - (pixel ? 9 : 0);
    const lines = [heading + (titleWidth > 5 ? bold(` "${clip(flat(b.title), titleWidth - 3)}"`) : "") + meta];
    const tasks = b.tasks;
    if (!this.zoom && h >= 28) {
      const blocked = tasks.filter((m) => m.stage === "blocked" || m.state === "paused").length;
      const divider = pixel ? t.fg("dim", "─".repeat(w - 9)) : rule;
      lines.push(
        divider,
        bold("Overview") +
          dim(` · ${tasks.filter((m) => m.stage === "done").length} of ${tasks.length} tasks done`) +
          (blocked ? t.fg("warning", ` · ${blocked} blocked`) : ""),
        `  ${flat(b.goal)}`,
      );
      for (const m of tasks.slice(0, Math.min(6, h - 25))) {
        let stage = m.stage;
        if (m.state === "paused") stage = "failed";
        if (m.state === "working") stage = "working";
        const [color, stamp] = stageLabels[stage];
        lines.push("  " + t.fg(color, stamp.padEnd(12)) + m.name + dim(` · ${flat(m.brief)}`));
      }
    }
    if (pixel) {
      const wing = accent("▟");
      const queen = kitty
        ? [beeCard(-1), "", ""]
        : [
            `  ${t.fg("warning", "▙▄▟")}`,
            wing + t.fg("warning", " ▛█▜ ") + accent("▙"),
            accent("▝▀") + t.fg("warning", "███") + accent("▀▘"),
            t.fg("warning", "  ▀▼▀"),
          ];
      queen.forEach((row, i) => {
        lines[i] = `${fit(lines[i], w - 9)}  ${row}`;
      });
    }
    const panes = this.zoom || h < 13 ? [this.pane] : this.panes;
    const room = Math.max(panes.length, h - lines.length - 3 - panes.length * 2);
    const rosterH =
      panes.length === 1 ? room : Math.min(roster.length + (this.details ? 3 : 0), Math.max(1, Math.round(room * 0.4)));
    let postH = room;
    if (panes.length > 1) {
      postH -= rosterH;
      if (this.showMessage) postH = Math.max(1, Math.min(Math.max(3, posts.length), Math.floor(postH * 0.5)));
    }
    const messageH = panes.length === 1 ? room : room - rosterH - postH;
    const section = (pane: Pane, note: string, body: string[], height: number) => {
      lines.push(rule, (this.pane === pane ? accent(bold(pane)) : bold(pane)) + dim(` · ${note}`));
      lines.push(...body.slice(0, height));
      for (let i = body.length; i < height; i++) lines.push("");
    };
    if (panes.includes("Roster")) {
      const same = roster.every((m) => m.model === roster[0].model && m.level === roster[0].level);
      const label = (m: Member) => `${flat(m.model.slice(m.model.indexOf("/") + 1))} (${m.level})`;
      const body: string[] = [];
      const selected = roster.findIndex((m) => m.name === this.member);
      const extra = this.details ? Math.min(3, rosterH - 1) : 0;
      const start = windowStart(selected, roster.length, rosterH - extra);
      const longest = Math.max(0, ...roster.map((m) => m.name.length));
      for (const [i, m] of roster.slice(start, start + rosterH - extra).entries()) {
        const last = b.posts.findLast((p) => p.author === m.name);
        const active = m.name === this.member && this.pane === "Roster";
        const work = m.state === "working";
        let bee = "   ";
        if (m.state !== "killed") bee = kitty ? `${beeCard(start + i, work && Date.now() % 800 < 400)}   ` : "🐝 ";
        const status = {
          working: t.fg("success", "● working"),
          paused: t.fg("warning", "! paused"),
          killed: dim("× killed"),
          waiting: dim("○ waiting"),
        };
        body.push(
          (active ? accent("> ") : "  ") +
            bee +
            (active ? accent(m.name.padEnd(longest)) : m.name.padEnd(longest)) +
            "  " +
            status[m.state] +
            dim((last ? `  posted ${age(last.time)}` : "") + (same ? "" : ` · ${label(m)}`)),
        );
        if (m.name === this.member && extra)
          body.push(
            ...[
              `     ${flat(m.brief)}`,
              dim(`     ${flat(m.cwd)}`),
              dim(`     ${flat(m.error ?? (m.activity || label(m)))}`),
            ].slice(0, extra),
          );
      }
      section(
        "Roster",
        `${roster.length} members, ${roster.filter((m) => m.state === "waiting").length} waiting` +
          (same && roster.length ? ` · all on ${label(roster[0])}` : ""),
        body,
        rosterH,
      );
    }
    if (panes.includes("Posts")) {
      const longest = Math.max(0, ...roster.map((m) => m.name.length));
      const body: string[] = [];
      let at = 0;
      for (const p of posts.slice(Math.max(0, index - postH), index + postH + 1)) {
        const focus = p === post;
        if (focus) at = body.length;
        const head = `${focus ? ">" : " "} #${String(p.id).padEnd(3)} ${clock(p).slice(0, 5)} ${p.author.padEnd(longest)} `;
        const summary = dim(flat(p.body)).replace(/@[\w-]+/g, (m) => t.fg("mdLink", m));
        body.push((focus ? accent(bold(head)) : head) + summary);
        if (this.expanded.has(p.id))
          body.push(...wrapTextWithAnsi(clean(p.body), Math.max(1, w - 4)).map((l) => `    ${l}`));
      }
      const start = this.expanded.has(post?.id ?? 0) ? at : windowStart(at, body.length, postH);
      section(
        "Posts",
        `${posts.length} total${this.filter ? ` · @${this.filter}` : ""}`,
        body.length ? body.slice(start) : [dim("  Waiting for posts…")],
        postH,
      );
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
        messageH,
      );
    }
    const hint = {
      Roster: "enter details",
      Message: "[ ] step",
      Posts: `enter ${this.showMessage ? "hide" : "show"} message · space expand`,
    }[this.pane];
    const status = post
      ? `Post ${index + 1}/${posts.length} (seq #${post.id} by ${post.author} at ${clock(post)}, ${age(post.time)})`
      : "No posts";
    lines.push(
      rule,
      (pending.length ? t.fg("warning", `${pending.length} waiting · q to respond · `) : "") + dim(status),
      `  ${["tab switch pane", hint, "p filter", "o open", "f follow", "z zoom", "esc back"]
        .map((s) => s.replace(/^\S+/, (k) => accent(bold(k))))
        .join(dim(" · "))}`,
    );
    return finish(lines);
  }
}
