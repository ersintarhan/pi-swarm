import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { overviewDir, privateDir } from "./overview.ts";

/** Part of a worker's conversation: `count` messages between two byte offsets of a file beside the session. */
export type Segment = { root: string; file: string; start: number; end: number; count: number };

/** After this many messages the session gets a segment. A crash before that loses nothing, see `tail`. */
const BATCH = 50;

/** Stands in for messages whose file is gone, so later indexes still fit. */
export const missing: AgentMessage = {
  role: "user", timestamp: 0,
  content: "[Swarm: an earlier part of this conversation is missing, because its file is no longer beside the session. Read the board and the files again before you rely on earlier work.]",
};

function readRange(path: string, start: number, end?: number) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (end !== undefined && end > size) throw new Error("Shorter than recorded");
    const buffer = Buffer.alloc((end ?? Math.max(size, start)) - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (!n) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

const parse = (buffer: Buffer) => buffer.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AgentMessage);

/** The messages of a segment, or undefined when its file is gone or damaged. */
export function readSegment(segment: Segment, sessionFile: string | undefined): AgentMessage[] | undefined {
  // A copied or synced session has the file beside itself, a session forked into another folder still knows the old one.
  for (const root of new Set([...(sessionFile ? [dirname(sessionFile)] : []), segment.root])) {
    try {
      const messages = parse(readRange(join(root, segment.file), segment.start, segment.end));
      if (messages.length === segment.count) return messages;
    } catch {
      // Try the next place.
    }
  }
}

/**
 * Writes worker conversations next to the session instead of into it, because Pi reads and scans its whole session file.
 * Every journal writes its own files, so a file holds one line of history even when the user moves through the session tree.
 */
export class Journal {
  private logs = new Map<string, { path: string; open: Segment }>();
  private root: string;
  private dir: string;

  constructor(sessionFile: string, sessionId: string, swarmId: string) {
    this.root = dirname(sessionFile);
    this.dir = join(overviewDir(join(this.root, "swarm"), sessionId, swarmId), "workers");
  }

  /** Appends messages and returns the segment to record, if it is time for one. */
  append(name: string, messages: AgentMessage[]) {
    let log = this.logs.get(name);
    const first = !log;
    if (!log) {
      for (const dir of [join(this.root, "swarm"), dirname(dirname(this.dir)), dirname(this.dir), this.dir]) privateDir(dir);
      const path = join(this.dir, `${name}-${randomBytes(4).toString("hex")}.jsonl`);
      log = { path, open: { root: this.root, file: relative(this.root, path).split(sep).join("/"), start: 0, end: 0, count: 0 } };
    }
    const text = messages.map((message) => `${JSON.stringify(message)}\n`).join("");
    appendFileSync(log.path, text, { flag: first ? "ax" : "a", mode: 0o600 });
    this.logs.set(name, log);
    log.open.end += Buffer.byteLength(text);
    log.open.count += messages.length;
    // The first one at once: without it a restart wouldn't know the file.
    return first || log.open.count >= BATCH ? this.take(name) : undefined;
  }

  /** What was appended since the last segment. */
  take(name: string): Segment | undefined {
    const log = this.logs.get(name);
    if (!log?.open.count) return;
    const segment = log.open;
    log.open = { ...segment, start: segment.end, count: 0 };
    return segment;
  }

  get names() {
    return [...this.logs.keys()];
  }

  /** Messages written after the last recorded segment, when Pi ended before it could record them. */
  tail(last: Segment): { segment: Segment; messages: AgentMessage[] } | undefined {
    // Another session's file goes on without this one, for example after a fork.
    if (!join(this.root, last.file).startsWith(this.dir + sep)) return;
    try {
      const buffer = readRange(join(this.root, last.file), last.end);
      const whole = buffer.subarray(0, buffer.lastIndexOf(10) + 1);
      const messages = parse(whole);
      if (messages.length) return { messages, segment: { ...last, root: this.root, start: last.end, end: last.end + whole.length, count: messages.length } };
    } catch {
      // Nothing usable. The recorded part is complete.
    }
  }
}
