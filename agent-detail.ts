import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, parseKey, truncateToWidth as clip, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BoardEvent, Member } from "./board.ts";
import type { Swarm } from "./swarm.ts";

const safe = (text: string) => text.replace(/\r\n/g, "\n").replaceAll("\t", "    ")
  .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const body = (content: string | readonly { type: string; text?: string }[]) => safe(
  typeof content === "string" ? content : content.flatMap((part) =>
    part.type === "text" ? [part.text ?? ""] : part.type === "image" ? ["[image]"] : [],
  ).join("\n"),
);

type Step = {
  kind: "tool" | "input" | "reply";
  label: string;
  text: string;
  expanded: string;
  result?: "ok" | "error";
};

/** Appends the steps of new messages. `calls` holds the tool calls still without a result. */
export function trajectory(messages: readonly AgentMessage[], steps: Step[] = [], calls = new Map<string, Step>()) {
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") {
          const args = safe(Object.entries(part.arguments).map(([key, value]) =>
            `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
          ).join("\n"));
          const step: Step = { kind: "tool", label: safe(part.name), text: args, expanded: args && `Arguments\n${args}` };
          steps.push(step);
          calls.set(part.id, step);
        } else if (part.type === "text" && part.text.trim()) {
          const text = safe(part.text);
          steps.push({ kind: "reply", label: "Assistant", text, expanded: text });
        }
      }
    } else if (message.role === "toolResult") {
      const output = body(message.content);
      const result = message.isError ? "error" : "ok";
      const details = `${message.isError ? "Error" : "Result"}\n${output || "(no text output)"}`;
      const step = calls.get(message.toolCallId);
      if (step) {
        step.result = result;
        step.expanded = [details, step.expanded].filter(Boolean).join("\n\n");
        calls.delete(message.toolCallId);
      } else steps.push({ kind: "tool", label: safe(message.toolName), text: output, expanded: details, result });
    } else if (message.role === "user") {
      const text = body(message.content);
      if (text.trim()) steps.push({ kind: "input", label: "Input", text, expanded: text });
    }
  }
  return steps;
}

function lastRunEnd(swarm: Swarm, m: Member) {
  let ran = false;
  for (const entry of swarm.ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== "pi-swarm-v1") continue;
    const event = entry.data as BoardEvent;
    if (event?.type === "start") ran = false;
    if (event?.type !== "member" || event.member.name !== m.name || event.member.started !== m.started) continue;
    if (event.member.state === "working") ran = true;
    else if (ran) return Date.parse(entry.timestamp);
  }
}

/** A collapsed step shows one line, so the rest of a long text isn't looked at. */
const summaryLength = 2000;

function elapsed(start: number, end: number | undefined) {
  if (end === undefined || !Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
  const seconds = Math.floor((end - start) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

export class AgentDetail {
  private line = 0;
  private start = 0;
  private page = 1;
  /** Collapsed steps are drawn only when they are in view. */
  private lines: { text: string | (() => string); step?: number }[] = [];
  private expanded = new Set<number>();
  private expandable: number[] = [];
  private seen = { of: "", count: 0, steps: [] as Step[], calls: new Map<string, Step>() };
  private wrapped = new WeakMap<Step, { text: string; width: number; lines: string[] }>();
  private ended?: { key: string; time?: number };
  private reanchor?: { step?: number; offset: number };
  private swarm: Swarm;
  private theme: Theme;
  private name: string;
  private refresh: () => void;
  private back: () => void;
  private exit: () => void;

  constructor(
    swarm: Swarm,
    theme: Theme,
    name: string,
    refresh: () => void,
    back: () => void,
    exit: () => void,
  ) {
    this.swarm = swarm;
    this.theme = theme;
    this.name = name;
    this.refresh = refresh;
    this.back = back;
    this.exit = exit;
  }

  handleInput(data: string) {
    if (isKeyRelease(data)) return;
    const key = parseKey(data);
    if (key === "escape") return this.back();
    if (key === "q" || key === "ctrl+c") return this.exit();
    if (key === "ctrl+o" || key === "space") {
      if (isKeyRepeat(data)) return;
      const step = this.lines[this.line]?.step;
      if (key === "space") {
        if (step === undefined) return;
        this.reanchor = { step, offset: 0 };
        const opening = !this.expanded.delete(step);
        if (opening) this.expanded.add(step);
        this.start = Math.max(this.start, this.line - Math.max(0, this.page - (opening ? 2 : 1)));
      } else {
        if (!this.expandable.length) return;
        this.reanchor ??= {
          step,
          offset: step === undefined
            ? this.lines.slice(0, this.line).filter((row) => row.step === undefined).length
            : this.line - this.lines.findIndex((row) => row.step === step),
        };
        this.expanded = new Set(this.expandable.every((i) => this.expanded.has(i)) ? [] : this.expandable);
      }
    } else if (key === "up" || key === "k") this.line--;
    else if (key === "down" || key === "j") this.line++;
    else if (key === "pageUp") this.line -= this.page;
    else if (key === "pageDown") this.line += this.page;
    else if (key === "ctrl+home" || key === "home") this.line = 0;
    else if (key === "ctrl+end" || key === "end") this.line = this.lines.length - 1;
    else return;
    this.line = Math.max(0, Math.min(this.line, this.lines.length - 1));
    this.refresh();
  }

  /** The steps so far. Conversations only grow, so a frame looks at new messages alone. */
  private steps() {
    const { swarm: { board, ctx: { sessionManager: manager } }, name } = this;
    const main = name === "coordinator";
    // The coordinator's conversation is a branch of the session, which can also change to another one.
    const of = main ? `${manager.getLeafId()}` : board.id ?? "";
    const count = main ? 0 : board.count(name);
    if (this.seen.of !== of || count < this.seen.count) {
      this.seen = { of, count: 0, steps: [], calls: new Map() };
      if (main) trajectory(manager.getBranch().flatMap((entry) => entry.type === "message" ? [entry.message] : []), this.seen.steps, this.seen.calls);
    }
    const { seen } = this;
    if (count > seen.count) {
      const released = board.released.get(name) ?? 0;
      const messages = board.history.get(name) ?? [];
      trajectory(seen.count < released ? this.swarm.conversation(name).slice(seen.count) : messages.slice(seen.count - released),
        seen.steps, seen.calls);
      seen.count = count;
    }
    return seen.steps;
  }

  private lastRunEnd(member: Member) {
    const key = `${member.started} ${member.state}`;
    if (this.ended?.key !== key) this.ended = { key, time: lastRunEnd(this.swarm, member) };
    return this.ended.time;
  }

  private header(height: number, count: string, member: Member | undefined, id: string | undefined) {
    const { swarm, name, theme: t } = this;
    const heading = t.fg("mdLink", t.bold(`main › ${safe(name)}`));
    if (height < 5) return [heading];
    const state = member?.state;
    const duration = member && elapsed(member.started, state === "working" ? Date.now() : this.lastRunEnd(member));
    const dot = state === "working" ? t.fg("warning", "●") : state === "paused" || state === "killed"
      ? t.fg("error", "×") : t.fg("muted", "○");
    const status = state === "working" ? "running" : state ?? "unknown";
    const since = state === "working" ? swarm.since.get(name) : undefined;
    const activity = member?.activity && since !== undefined ? `${flat(safe(member.activity))} ${elapsed(since, Date.now()) ?? ""}`.trim() : "";
    // A model rarely thinks this long, and a command that does is often stuck.
    const long = since !== undefined && Date.now() - since > 5 * 60_000;
    const now = activity && ` · ${long ? t.fg("warning", activity) : activity}`;
    const model = member?.model ? t.fg("muted", ` · ${flat(safe(member.model))}`) : "";
    const meta = `${dot} ${status}${now} · ${duration ? `${duration} · ` : ""}${count}${model}`;
    return [heading, meta, ...(id && height >= 8 ? [t.fg("muted", `ID: ${safe(id)}`)] : [])];
  }

  private stepLine(step: Step, open: boolean, width: number) {
    const { theme: t } = this;
    const summary = flat(step.text.slice(0, summaryLength));
    if (step.kind !== "tool")
      return `${t.fg("muted", open ? "▾" : "▸")} ${step.label}${summary ? ` · ${summary}` : ""}`;
    const marker = step.result === "ok" ? t.fg("success", "●") : step.result === "error"
      ? t.fg("error", "×") : t.fg("muted", "○");
    const name = t.fg("warning", t.bold(step.label));
    const lead = `${marker} ${name}(`;
    return `${lead}${clip(summary, Math.max(0, width - 1 - visibleWidth(lead)), "…")})`;
  }

  private content(bodyWidth: number, member: Member | undefined, tools: string[] | undefined, steps: Step[], count: string) {
    const { theme: t } = this;
    const muted = (text: string) => t.fg("muted", text);
    const rule = t.fg("dim", "─".repeat(Math.min(bodyWidth, 64)));
    const rows: typeof this.lines = [];
    const push = (text: string | (() => string), step?: number) => rows.push({ text, step });
    const indented = (text: string, indent: string) => {
      const prefix = bodyWidth > indent.length ? indent : "";
      return wrapTextWithAnsi(text, bodyWidth - prefix.length).map((line) => prefix + line);
    };
    const wrap = (text: string, indent = "") => {
      for (const line of indented(text, indent)) push(line);
    };
    const section = (label: string) => {
      push(rule);
      push("");
      push(t.bold(label));
    };
    section("Prompt");
    wrap(safe(member?.brief || "No assignment recorded"));
    section("Tools");
    wrap(tools ? safe(tools.join(", ") || "None") : muted("Loadout not recorded for this session"), "  ");
    section(`Trajectory — ${safe(this.name)} (${count})`);
    push("");
    if (!steps.length) push(muted("No steps recorded yet"));
    for (const [i, step] of steps.entries()) {
      const open = this.expanded.has(i);
      push(() => this.stepLine(step, open, bodyWidth), step.expanded ? i : undefined);
      if (!open) continue;
      let wrapped = this.wrapped.get(step);
      if (wrapped?.text !== step.expanded || wrapped.width !== bodyWidth) {
        wrapped = { text: step.expanded, width: bodyWidth, lines: indented(step.expanded, "    ") };
        this.wrapped.set(step, wrapped);
      }
      for (const line of wrapped.lines) push(line, i);
    }
    if (member?.error) wrap(t.fg("error", `Paused: ${safe(member.error)}`));
    return rows;
  }

  private controls(width: number, height: number) {
    const { theme: t } = this;
    const hint = (...parts: [string, string][]) => parts.map(([key, action]) =>
      t.fg("mdLink", key) + t.fg("muted", action),
    ).join(t.fg("muted", " · "));
    const motion = width >= 80
      ? hint(["↑/↓", " scroll"], ["PgUp/PgDn", " page"], ["Space", " toggle item"], ["Ctrl+O", " toggle all"], ["Esc", " back"])
      : hint(["↑↓", ""], ["PgUp/PgDn", ""], ["Ctrl+Home/End", ""]);
    const folds = hint(["Ctrl+O", " all"], ["Space", " item"], ["Esc", " back"]);
    return height >= 9 ? [motion, ...(width < 80 ? [folds] : [])]
      : height >= 4 ? [folds] : [];
  }

  render(width: number, height: number) {
    const { swarm, name, theme: t } = this;
    const member = swarm.board.members.get(name);
    const agent = swarm.agents.get(name);
    const main = name === "coordinator";
    const manager = swarm.ctx.sessionManager;
    const id = main ? manager.getSessionId() : agent?.sessionId;
    const tools = main ? swarm.pi.getActiveTools() : agent?.state.tools.map((tool) => tool.name);
    const streaming = agent?.state.streamingMessage;
    const recorded = this.steps();
    const steps = streaming && streaming !== swarm.board.history.get(name)?.at(-1) ? [...recorded, ...trajectory([streaming])] : recorded;
    this.expandable = steps.flatMap((step, i) => step.expanded ? [i] : []);
    const count = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
    const title = this.header(height, count, member, id);
    const keys = this.controls(width, height);
    const numbered = height >= 9;
    const rows = this.content(width >= 8 ? width - 2 : width, member, tools, steps, count);
    if (this.reanchor) {
      const { step, offset } = this.reanchor;
      const matches = rows.flatMap((row, i) => row.step === step ? [i] : []);
      const line = matches[Math.min(offset, matches.length - 1)] ?? this.line;
      // Keep the same cursor row where possible when earlier nodes change height.
      this.start += line - this.line;
      this.line = line;
      this.reanchor = undefined;
    }
    this.lines = rows;
    this.line = Math.min(this.line, rows.length - 1);
    this.page = Math.max(1, height - title.length - keys.length - Number(numbered));
    this.start = Math.max(0, Math.min(this.start, this.line, rows.length - this.page), this.line - this.page + 1);
    const end = Math.min(rows.length, this.start + this.page);
    const viewport = rows.slice(this.start, end).map((row, i) => {
      const active = row.step !== undefined && this.start + i === this.line;
      const prefix = width >= 8 ? (active ? t.fg("mdLink", "› ") : "  ") : "";
      return prefix + (typeof row.text === "string" ? row.text : row.text());
    });
    while (viewport.length < this.page) viewport.push("");
    const range = t.fg("muted", `(${this.start + 1}–${end} of ${rows.length} lines)`);
    return [...title, ...viewport, ...(numbered ? [range] : []), ...keys]
      .slice(0, height).map((line) => clip(line, width));
  }
}
