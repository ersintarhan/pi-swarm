import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { summaryMessage, type Compaction } from "./compact.ts";
import { missing, type Segment } from "./journal.ts";

export const stages = ["working", "review", "waiting", "blocked", "failed", "done"] as const;
export type Stage = (typeof stages)[number];
export type Member = {
  name: string;
  group?: string;
  brief: string;
  model: string;
  /** The user's choices in order, when there is a fallback. */
  models?: string[];
  /** Whether the fallbacks share the load instead of following the list. */
  spread?: boolean;
  level: ThinkingLevel;
  /** The level for each of `models`, when the user set one for some of them. */
  levels?: Record<string, ThinkingLevel>;
  cwd: string;
  branch?: string;
  readOnly?: boolean;
  /** Extra Pi tools and skills from the role in swarm.json. */
  tools?: string[];
  skills?: string[];
  /** Whether workspace tools are reached through scripts instead of one call each. */
  codemode?: boolean;
  fork?: string;
  narrator?: boolean;
  state: "working" | "waiting" | "paused" | "killed";
  stage: Stage;
  error?: string;
  cursor: number;
  /** Posts after the cursor that the member received directly, so read_board doesn't repeat them. */
  delivered?: number[];
  started: number;
  activity: string;
};
export type Post = {
  id: number;
  author: string;
  body: string;
  time: number;
  to: string[];
  stage?: Stage;
  brief?: boolean;
  final?: boolean;
};
export type SwarmPlan = {
  goal: { title: string; line: string };
  tasks: Record<string, string>;
  threads: { id: string; title: string; goal: string; tasks: string[] }[];
};
export type Narration = { running_summary: string; as_of_seq: number };
export type BoardEvent =
  | { type: "start"; goal: string; title: string; id?: string }
  | { type: "plan"; plan: SwarmPlan }
  | { type: "narration"; narration: Narration }
  | { type: "member"; member: Member }
  | { type: "post"; post: Post }
  | { type: "history"; name: string; messages: AgentMessage[] }
  /** Messages kept in a file beside the session. */
  | { type: "log"; name: string; segment: Segment }
  | { type: "compact"; name: string; compaction: Compaction }
  | { type: "title"; title: string }
  | { type: "dispatch"; state: "pending" | "warned"; goal?: string }
  | { type: "complete" | "resume" | "finish" };

export function observer(name: string) {
  return name === "monitor" || name === "narrator";
}

export function mentions(body: string) {
  const plain = body.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/g, "");
  const names = [...plain.matchAll(/(?<![\w./+!-])@([a-z][\w-]*)/gi)].map((m) => m[1].toLowerCase());
  return [...new Set(names)];
}

export function formatPost(post: Post) {
  return `#${post.id} ${post.author}${post.stage ? ` (${post.stage})` : ""}: ${post.body}`;
}

export class Board {
  id?: string;
  plan?: SwarmPlan;
  narration?: Narration;
  title = "";
  goal = "";
  taskAfter = 0;
  /** Posts each member has read from the board since its last delivery. */
  shown = new Map<string, Set<number>>();
  done = false;
  completed = false;
  dispatch: "pending" | "warned" | "assigned" = "pending";
  members = new Map<string, Member>();
  posts: Post[] = [];
  /** Conversations in memory. The first `released` messages of a member are only in its files. */
  history = new Map<string, AgentMessage[]>();
  released = new Map<string, number>();
  compactions = new Map<string, Compaction>();
  /** When each member last posted. */
  posted = new Map<string, number>();
  private feeds = new Map<string, { seen: number; posts: Post[] }>();
  private touched = new Set<string>();
  save: (event: BoardEvent) => void = () => {};

  apply(event: BoardEvent) {
    switch (event.type) {
      case "narration":
        this.narration = event.narration;
        break;
      case "plan":
        this.plan = event.plan;
        this.narration = undefined;
        break;
      case "start":
        this.id = event.id;
        this.taskAfter = 0;
        this.plan = this.narration = undefined;
        this.title = event.title;
        this.goal = event.goal;
        this.done = this.completed = false;
        this.dispatch = "pending";
        this.members.clear();
        this.posts = [];
        this.history.clear();
        this.released.clear();
        this.compactions.clear();
        this.posted.clear();
        this.feeds.clear();
        break;
      case "title":
        this.title = event.title;
        break;
      case "member":
        this.members.set(event.member.name, { ...event.member });
        break;
      case "dispatch":
        this.dispatch = event.state;
        if (event.state === "pending") {
          this.taskAfter = this.posts.length;
          this.plan = this.narration = undefined;
          if (event.goal) {
            this.goal = event.goal;
            this.title = event.goal.replace(/\s+/g, " ").slice(0, 52);
          }
        }
        break;
      case "post":
        this.posts.push(event.post);
        this.posted.set(event.post.author, event.post.time);
        // Both new briefs and reuse are coordinator posts to resolved, live recipients.
        if (!event.post.final && event.post.author === "coordinator" && event.post.to.some((name) => !observer(name) && name !== "coordinator"))
          this.dispatch = "assigned";
        break;
      case "history": {
        const log = this.history.get(event.name) ?? [];
        log.push(...event.messages);
        this.history.set(event.name, log);
        break;
      }
      case "compact":
        this.compactions.set(event.name, event.compaction);
        break;
      case "complete":
        this.completed = true;
        break;
      case "resume":
        this.completed = false;
        break;
      case "finish":
        this.done = true;
        this.completed = false;
        for (const m of this.roster) {
          if (m.state === "working") m.state = "waiting";
          m.activity = "";
        }
        break;
    }
  }

  /** Messages of a member so far, also those no longer in memory. */
  count(name: string) {
    return (this.released.get(name) ?? 0) + (this.history.get(name)?.length ?? 0);
  }

  /** Forgets the first messages, up to an index into the whole conversation. */
  release(name: string, until: number) {
    const from = this.released.get(name) ?? 0;
    if (until <= from) return;
    this.history.set(name, (this.history.get(name) ?? []).slice(until - from));
    this.released.set(name, until);
  }

  /** The member's compaction, with indexes into the messages in memory. */
  compaction(name: string): Compaction | undefined {
    const compaction = this.compactions.get(name);
    const released = this.released.get(name) ?? 0;
    return compaction && { ...compaction, from: Math.max(0, compaction.from - released), at: Math.max(0, compaction.at - released) };
  }

  /** What the member's model sees. */
  context(name: string): AgentMessage[] {
    const log = this.history.get(name) ?? [];
    const compaction = this.compaction(name);
    const tail = log.slice(compaction?.from ?? 0);
    // One note is enough, however many messages are gone.
    const gone = tail.lastIndexOf(missing);
    return [...(compaction ? [summaryMessage(compaction)] : []), ...tail.filter((message, i) => message !== missing || i === gone)];
  }

  record(event: BoardEvent) {
    this.apply(event);
    this.save(event);
  }

  update(member: Member) {
    this.members.set(member.name, member);
    this.touched.delete(member.name);
    this.save({ type: "member", member: { ...member } });
  }

  /** Changes what a member has read. Saved with its next real change, because losing it only repeats some posts. */
  private touch(member: Member) {
    this.members.set(member.name, member);
    this.touched.add(member.name);
  }

  saveTouched() {
    for (const name of [...this.touched]) this.update(this.members.get(name)!);
  }

  get roster() {
    return [...this.members.values()].sort(
      (a, b) => Number(b.name === "coordinator") - Number(a.name === "coordinator") || a.name.localeCompare(b.name),
    );
  }

  get tasks() {
    return this.roster.filter((m) => m.name !== "coordinator" && !observer(m.name) && m.state !== "killed");
  }

  recipients(body: string) {
    const to = new Set<string>();
    const warnings: string[] = [];
    for (const name of mentions(body)) {
      if (["name", "mention", "worker-name", "username"].includes(name))
        throw new Error(`Use a real member or quote the placeholder "@${name}".`);
      const matches = this.roster.filter((m) => name === "all" || m.name === name || m.group === name);
      if (!matches.length) warnings.push(`Unknown @${name}`);
      for (const m of matches) {
        if (m.state === "killed") {
          if (name === m.name) warnings.push(`@${name} was killed`);
        } else to.add(m.name);
      }
    }
    return { to: [...to], warnings };
  }

  post(author: string, body: string, stage?: Stage, kind?: "brief" | "final") {
    if (author === "narrator") throw new Error("The narrator cannot post to the board");
    const member = this.members.get(author);
    if (this.done || !member || member.state === "killed") throw new Error("Inactive swarm member");
    body = body.trim();
    if (!body || Buffer.byteLength(body) > 9500) throw new Error("Post must be 1–9500 bytes; split long reports.");
    const { to, warnings } = this.recipients(body);
    const post: Post = { id: this.posts.length + 1, author, body, time: Date.now(), to, stage };
    if (kind) post[kind] = true;
    if (stage && stage !== member.stage) {
      member.stage = stage;
      this.update(member);
    }
    this.record({ type: "post", post });
    return { post, warnings };
  }

  feed(name?: string) {
    if (!name) return this.posts;
    // Asked for on every frame of a filtered board, so only new posts are looked at.
    const feed = this.feeds.get(name) ?? { seen: 0, posts: [] };
    for (const post of this.posts.slice(feed.seen)) if (post.author === name || post.to.includes(name)) feed.posts.push(post);
    feed.seen = this.posts.length;
    this.feeds.set(name, feed);
    return feed.posts;
  }

  /** Unread posts leave out what the member already has; an explicit range or the tail shows everything. */
  read(member: Member, after = member.cursor, limit = 20, latest = false) {
    const unread = !latest && after === member.cursor;
    const has = (post: Post) => post.author === member.name || !!member.delivered?.includes(post.id);
    const page: Post[] = [];
    const omitted: number[] = [];
    let bytes = 0;
    let end = after;
    for (const post of latest ? this.posts.slice(-limit).reverse() : this.posts.slice(after)) {
      if (unread && has(post)) omitted.push(post.id);
      else {
        bytes += Buffer.byteLength(formatPost(post)) + 1;
        if (page.length === limit || bytes > 9800) break;
        page.push(post);
      }
      end = post.id;
    }
    if (latest) {
      page.reverse();
      end = this.posts.length;
    }
    const start = latest ? end - page.length : after;
    // Jumping ahead may skip chatter but never acknowledge a missed @mention.
    const skipped = this.posts.slice(member.cursor, start).find((p) => !has(p) && p.to.includes(member.name));
    if (end > start) {
      member.cursor = Math.max(member.cursor, skipped ? skipped.id - 1 : end);
      member.delivered = member.delivered?.filter((id) => id > member.cursor);
      this.touch(member);
    }
    this.shown.set(member.name, new Set([...(this.shown.get(member.name) ?? []), ...page.map((post) => post.id)]));
    const lines = page.map(formatPost);
    if (!lines.length) lines.push("No new posts.");
    if (omitted.length) lines.push(`Left out, you wrote or already received them: ${omitted.map((id) => `#${id}`).join(", ")}.`);
    if (end < this.posts.length) lines.push(unread ? "More: read_board()." : `More: read_board(after=${end}).`);
    if (skipped) lines.push(`Unread mention #${skipped.id}: read_board(after=${member.cursor}).`);
    return lines.join("\n");
  }

  /** Records posts that went straight into the member's conversation. */
  delivered(member: Member, ids: number[]) {
    const fresh = ids.filter((id) => id > member.cursor);
    if (!fresh.length) return;
    member.delivered = [...(member.delivered ?? []), ...fresh];
    this.touch(member);
  }
}
