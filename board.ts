import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";

export const stages = ["working", "review", "waiting", "blocked", "failed", "done"] as const;
export type Stage = (typeof stages)[number];
export type Member = {
  name: string;
  group?: string;
  brief: string;
  model: string;
  level: ThinkingLevel;
  cwd: string;
  branch?: string;
  readOnly?: boolean;
  fork?: string;
  state: "working" | "waiting" | "paused" | "killed";
  stage: Stage;
  error?: string;
  cursor: number;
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
};
export type BoardEvent =
  | { type: "start"; goal: string; title: string }
  | { type: "member"; member: Member }
  | { type: "post"; post: Post }
  | { type: "history"; name: string; messages: AgentMessage[] }
  | { type: "title"; title: string }
  | { type: "complete" | "resume" | "finish" };

export function mentions(body: string) {
  const plain = body.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/g, "");
  const names = [...plain.matchAll(/(?<![\w./+!-])@([a-z][\w-]*)/gi)].map((m) => m[1].toLowerCase());
  return [...new Set(names)];
}

export function formatPost(post: Post) {
  return `#${post.id} ${post.author}${post.stage ? ` (${post.stage})` : ""}: ${post.body}`;
}

export class Board {
  title = "";
  goal = "";
  done = false;
  completed = false;
  members = new Map<string, Member>();
  posts: Post[] = [];
  history = new Map<string, AgentMessage[]>();
  save: (event: BoardEvent) => void = () => {};

  apply(event: BoardEvent) {
    switch (event.type) {
      case "start":
        this.title = event.title;
        this.goal = event.goal;
        this.done = this.completed = false;
        this.members.clear();
        this.posts = [];
        this.history.clear();
        break;
      case "title":
        this.title = event.title;
        break;
      case "member":
        this.members.set(event.member.name, { ...event.member });
        break;
      case "post":
        this.posts.push(event.post);
        break;
      case "history": {
        const log = this.history.get(event.name) ?? [];
        log.push(...event.messages);
        this.history.set(event.name, log);
        break;
      }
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

  record(event: BoardEvent) {
    this.apply(event);
    this.save(event);
  }

  update(member: Member) {
    this.members.set(member.name, member);
    this.save({ type: "member", member: { ...member } });
  }

  get roster() {
    return [...this.members.values()].sort(
      (a, b) => Number(b.name === "coordinator") - Number(a.name === "coordinator") || a.name.localeCompare(b.name),
    );
  }

  get tasks() {
    return this.roster.filter((m) => !["monitor", "coordinator"].includes(m.name) && m.state !== "killed");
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

  post(author: string, body: string, stage?: Stage) {
    const member = this.members.get(author);
    if (this.done || !member || member.state === "killed") throw new Error("Inactive swarm member");
    body = body.trim();
    if (!body || Buffer.byteLength(body) > 9500) throw new Error("Post must be 1–9500 bytes; split long reports.");
    const { to, warnings } = this.recipients(body);
    const post = { id: this.posts.length + 1, author, body, time: Date.now(), to, stage };
    if (stage) {
      member.stage = stage;
      this.update(member);
    }
    this.record({ type: "post", post });
    return { post, warnings };
  }

  feed(name?: string) {
    return name ? this.posts.filter((p) => p.author === name || p.to.includes(name)) : this.posts;
  }

  read(member: Member, after = member.cursor, limit = 20, latest = false) {
    const candidates = latest ? this.posts.slice(-limit).reverse() : this.posts.slice(after, after + limit);
    const page: string[] = [];
    let bytes = 0;
    for (const post of candidates) {
      const line = formatPost(post);
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > 9800) break;
      page.push(line);
    }
    if (latest) page.reverse();
    const start = latest ? this.posts.length - page.length : after;
    const end = start + page.length;
    // Jumping ahead may skip chatter but never acknowledge a missed @mention.
    const skipped = this.posts
      .slice(member.cursor, start)
      .find((p) => p.author !== member.name && p.to.includes(member.name));
    if (page.length) {
      member.cursor = Math.max(member.cursor, skipped ? skipped.id - 1 : end);
      this.update(member);
    }
    if (end < this.posts.length) page.push(`More: read_board(after=${end}).`);
    if (skipped) page.push(`Unread mention #${skipped.id}: read_board(after=${member.cursor}).`);
    return page.join("\n") || "No new posts.";
  }
}
