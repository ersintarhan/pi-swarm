import { execFile } from "node:child_process";
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { getLanguageFromPath, highlightCode, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, mixColors, parseKey, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clean } from "./ui.ts";

const run = promisify(execFile);
const patchLimit = 512 * 1024;
const display = (s: string) => clean(s.replaceAll("\n", "\\n").replaceAll("\t", "\\t"));
type Change = { status: string; path: string };

async function git(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024, noIndex = false) {
  try {
    const { stdout } = await run(
      "git",
      ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...args],
      { cwd, maxBuffer, timeout: 5000, encoding: "buffer" },
    );
    return stdout;
  } catch (error) {
    const e = error as Error & { code?: number | string; stdout?: Buffer; stderr?: Buffer; killed?: boolean };
    if (noIndex && e.code === 1 && e.stdout && !e.stderr?.length) return e.stdout;
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("Git output exceeds the viewer limit.");
    if (e.killed) throw new Error("Git took too long.");
    if (e.code === "ENOENT") throw new Error("Git is not installed.");
    throw new Error(e.stderr?.toString().trim() || "Unable to read Git changes.");
  }
}

export async function listChanges(cwd: string) {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).toString().slice(0, -1);
  // Disabling rename detection keeps each NUL-delimited status record to one path.
  const status = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=dirty", "-uall"]);
  const entries = new TextDecoder("utf-8", { fatal: true }).decode(status).split("\0");
  return {
    root,
    files: entries.filter(Boolean).map((entry): Change => ({ status: entry.slice(0, 2), path: entry.slice(3) })),
  };
}

export async function fileDiff(root: string, file: Change) {
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=dirty", "--submodule=short"];
  const sections: { label: string; patch: string }[] = [];
  const read = async (label: string, args: string[], noIndex = false) => {
    // shortcut: bound each patch to 512 KiB; stream pages if large patch review is needed.
    const patch = (await git(root, ["diff", ...flags, ...args], patchLimit, noIndex)).toString().replace(/\n$/, "");
    if (patch) sections.push({ label, patch });
  };
  if (file.status === "??") {
    const path = join(root, file.path);
    const stat = await lstat(path);
    // Git's no-index directory detection follows symlinks, even with --no-ext-diff.
    if (stat.isSymbolicLink()) {
      const target = display(await readlink(path));
      return [{ label: "Untracked", patch: "new file mode 120000\n@@ -0,0 +1 @@\n+" + target }];
    }
    if (!stat.isFile()) throw new Error("Not a regular file or symlink.");
    await read("Untracked", ["--no-index", "--", "/dev/null", "./" + file.path], true);
  } else {
    if (file.status[0] !== " ") await read("Staged", ["--cached", "--", file.path]);
    if (file.status[1] !== " ") await read("Unstaged", ["--", file.path]);
  }
  return sections;
}

type CodeRow = { mark: "+" | "-" | " "; number: number; text: string };
type Note = { text: string };
type Hunk = { gap: number; rows: (CodeRow | Note)[] };

export function parsePatch(patch: string) {
  const parts: (Hunk | Note)[] = [];
  let hunk: Hunk | undefined;
  let oldLine = 0;
  let newLine = 1;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      const start = Number(header[2]) + Number(header[3] === "0");
      parts.push(hunk = { gap: Math.max(0, start - newLine), rows: [] });
      newLine = start;
      continue;
    }
    if (line.startsWith("@@")) hunk = undefined;
    const mark = line[0] ?? " ";
    const text = clean(line.replaceAll("\t", "    "));
    if (hunk) {
      if (mark === "+") hunk.rows.push({ mark, number: newLine++, text: text.slice(1) });
      else if (mark === "-") hunk.rows.push({ mark, number: oldLine++, text: text.slice(1) });
      else if (mark === " ") {
        hunk.rows.push({ mark, number: newLine++, text: text.slice(1) });
        oldLine++;
      } else hunk.rows.push({ text });
    } else if (!/^(diff --git |index |--- |\+\+\+ )/.test(line)) parts.push({ text });
  }
  return parts;
}

const graphemes = new Intl.Segmenter();
function highlightReplacement(old: string, next: string) {
  let start = 0;
  let end = 0;
  while (start < old.length && old[start] === next[start]) start++;
  while (end < Math.min(old.length, next.length) - start && old.at(-1 - end) === next.at(-1 - end)) end++;
  const bodies = [old, next].map((text) => text.slice(start, text.length - end));
  return [old, next].map((text, side) => {
    const body = bodies[side];
    if (!body) return [];
    const other = bodies[1 - side];
    if (other.includes(body)) return [];
    const inner = other ? body.indexOf(other) : -1;
    const spans = inner < 0 ? [[0, body.length]] : [[0, inner], [inner + other.length, body.length]];
    const segments = graphemes.segment(text);
    let at = 0;
    return spans.flatMap(([startOffset, endOffset]) => {
      if (startOffset === endOffset) return [];
      const left = segments.containing(start + startOffset);
      const right = segments.containing(start + endOffset - 1);
      if (!left || !right) return [];
      const from = Math.max(at, visibleWidth(text.slice(0, left.index)));
      at = visibleWidth(text.slice(0, right.index + right.segment.length));
      return at > from ? [{ from, length: at - from }] : [];
    });
  });
}

function renderPatch(patch: string, path: string, theme: Theme, width: number) {
  const parts = parsePatch(patch);
  let digits = 1;
  for (const part of parts) {
    if (!("rows" in part)) continue;
    for (const row of part.rows) if ("number" in row) digits = Math.max(digits, String(row.number).length);
  }
  digits = Math.min(digits, Math.max(0, width - 6));
  const bodyWidth = Math.max(1, width - digits - 1);
  const codeWidth = Math.max(1, bodyWidth - 3);
  const indent = " ".repeat(digits + 1);
  const lang = getLanguageFromPath(path);
  const palette = {
    "+": { fg: "toolDiffAdded", bg: "toolSuccessBg" },
    "-": { fg: "toolDiffRemoved", bg: "toolErrorBg" },
  } as const;
  const notes = (text: string, color: "muted" | "accent" = "muted") =>
    wrapTextWithAnsi(text, codeWidth).map((line) => indent + "   " + theme.fg(color, line));

  return parts.flatMap((part) => {
    if (!("rows" in part)) return notes(part.text);
    const lines = part.gap
      ? notes(`⋯ ${part.gap} unchanged ${part.gap === 1 ? "line" : "lines"}`, "accent")
      : [];
    const code = part.rows.filter((row) => "mark" in row);
    const old = code.filter(({ mark }) => mark !== "+").map(({ text }) => text);
    const next = code.filter(({ mark }) => mark !== "-").map(({ text }) => text);
    // shortcut: highlight each visible hunk independently; use a stateful highlighter if context outside hunks is needed.
    const syntax = (rows: string[]) => lang ? highlightCode(rows.join("\n"), lang) : rows;
    const before = syntax(old);
    const after = syntax(next);
    let oldIdx = 0;
    let newIdx = 0;
    let idx = 0;
    let replacement: ReturnType<typeof highlightReplacement> | undefined;
    for (const row of part.rows) {
      if (!("mark" in row)) {
        lines.push(...notes(row.text));
        continue;
      }
      const { mark, number, text } = row;
      let styled = (mark === "-" ? before[oldIdx] : after[newIdx]) ?? text;
      if (mark !== "+") oldIdx++;
      if (mark !== "-") newIdx++;
      // A single removed/added pair has an unambiguous inline comparison.
      if (mark === "-" && code[idx - 1]?.mark !== "-" && code[idx + 1]?.mark === "+" && code[idx + 2]?.mark !== "+") {
        replacement = highlightReplacement(text, code[idx + 1].text);
      }
      const change = mark === " " ? undefined : palette[mark];
      if (change && replacement) {
        const ranges = replacement[mark === "-" ? 0 : 1];
        if (ranges.length) {
          const tint = mixColors(theme.colors[change.bg], theme.colors[change.fg], 0.28);
          let at = 0;
          let highlighted = "";
          for (const { from, length } of ranges) {
            const segment = sliceByColumn(styled, from, length, true);
            highlighted += sliceByColumn(styled, at, from - at, true)
              + theme.style(segment, { bg: tint }) + theme.getBgAnsi(change.bg);
            at = from + length;
          }
          styled = highlighted + sliceByColumn(styled, at, visibleWidth(styled) - at, true);
        }
        if (mark === "+") replacement = undefined;
      }
      const label = digits ? String(number).slice(-digits).padStart(digits) : "";
      const symbol = change ? theme.fg(change.fg, mark === "-" ? "−" : "+") : " ";
      for (const [i, line] of wrapTextWithAnsi(styled, codeWidth).entries()) {
        const gutter = i ? indent : theme.fg("muted", label) + " ";
        const body = (i ? "   " : " " + symbol + " ") + line + "\x1b[39m";
        lines.push(gutter + (change
          ? theme.bg(change.bg, body + theme.getBgAnsi(change.bg) + " ".repeat(Math.max(0, bodyWidth - visibleWidth(body))))
          : body));
      }
      idx++;
    }
    return lines;
  });
}

const movement: Record<string, number> = { up: -1, k: -1, down: 1, j: 1, home: -Infinity, end: Infinity };

export async function openDiff(ctx: ExtensionContext) {
  if (ctx.mode !== "tui") return ctx.ui.notify("/diff requires interactive mode.", "error");

  try {
    const { root, files } = await listChanges(ctx.cwd);
    if (!files.length) return ctx.ui.notify("No uncommitted changes.", "info");

    await ctx.ui.custom<void>((tui, theme, _keys, done) => {
      let selected = 0;
      type Detail = { sections?: Awaited<ReturnType<typeof fileDiff>>; error?: string };
      let detail: Detail | undefined;
      let top = 0;
      let cache: { width: number; lines: string[] } | undefined;
      const page = () => Math.max(1, tui.terminal.rows - 2);
      const accent = (s: string) => theme.fg("accent", s);
      const open = () => {
        const current: Detail = {};
        detail = current;
        cache = undefined;
        top = 0;
        void fileDiff(root, files[selected]).then(
          (sections) => { current.sections = sections; },
          (e: Error) => { current.error = display(e.message); },
        ).then(() => { if (current === detail) tui.requestRender(); });
      };

      function patchLines(width: number): string[] {
        if (!detail) return [];
        if (detail.error) return [theme.fg("error", detail.error)];
        if (!detail.sections) return ["Loading…"];
        if (!detail.sections.length) return ["No patch available."];
        if (cache?.width !== width) {
          const lines = detail.sections.flatMap(({ label, patch }) => [accent(label), ...renderPatch(patch, files[selected].path, theme, width)]);
          cache = { width, lines };
        }
        return cache.lines;
      }

      return {
        invalidate() { cache = undefined; },
        handleInput(data: string) {
          if (isKeyRelease(data)) return;
          const key = parseKey(data);
          if (key === "q" || key === "ctrl+c") return done();
          if (key === "escape") {
            if (!detail) return done();
            detail = cache = undefined;
          } else if (detail && (key === "left" || key === "right")) {
            const next = selected + (key === "left" ? -1 : 1);
            if (next < 0 || next >= files.length) return;
            selected = next;
            open();
          } else if (!detail && (key === "enter" || key === "return")) open();
          else {
            const delta = key === "pageUp" ? -page() : key === "pageDown" ? page() : movement[key ?? ""];
            if (!delta) return;
            if (detail) top = Math.max(0, Math.min(top + delta, (cache?.lines.length ?? 0) - page()));
            else selected = Math.max(0, Math.min(selected + delta, files.length - 1));
          }
          tui.requestRender();
        },
        render(width: number) {
          const height = page();
          const file = files[selected];
          const heading = detail
            ? accent((selected + 1) + "/" + files.length + "  " + display(file.path))
            : accent("All Changes · " + files.length);
          const help = detail ? "←/→ files   ↑/↓ scroll   Esc back" : "↑/↓ select   Enter open   Esc close";
          const lines = detail ? patchLines(width) : [];
          const start = detail ? (top = Math.min(top, Math.max(0, lines.length - height)))
            : Math.max(0, Math.min(selected - Math.floor(height / 2), files.length - height));
          const content = detail ? lines.slice(start, start + height)
            : files.slice(start, start + height).map(({ path, status }, i) => {
                const row = status + "  " + display(path);
                return start + i === selected ? accent("› " + row) : "  " + row;
              });
          const result = [heading, ...content];
          while (result.length < height + 1) result.push("");
          result.push(theme.fg("muted", help));
          return result.map((line) => truncateToWidth(line, width, "…", true));
        },
      };
    }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } });
  } catch (e) {
    ctx.ui.notify(display(e instanceof Error ? e.message : String(e)), "error");
  }
}
