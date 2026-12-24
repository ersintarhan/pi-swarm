import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, RetryPolicy, Usage } from "@earendil-works/pi-ai";
import { thin } from "./checkpoint.ts";
import {
  calculateContextTokens, compact, convertToLlm, estimateTokens, findCutPoint, serializeConversation, type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const timeoutMs = 600_000;

// Pi's update prompt preserves everything, so repeated summaries would only grow.
const focus = `what this swarm worker needs to continue its assignment.

SIZE LIMIT. This overrides any instruction above to preserve all previous information. Keep the whole summary under 16,000 characters and condense the previous summary instead of copying it:
- Keep complete: open work, blockers, unanswered questions and who must answer them, and every instruction or limit from the user or coordinator.
- Name the files changed, the branch, and any commit or uncommitted state that others depend on.
- Give the exact command and result of checks that ran. Call work done only when a result shows it.
- Long tool results are cut to their beginning in the conversation above, but the worker saw them whole. Never report a read or command as partial or unfinished because of that. If the worker acted on a result, treat it as read.
- Cite board posts by #id. They can be read again with read_board, so do not repeat them.
- Leave out what was replaced and details that can be read again from a file.`;

export type Compaction = { summary: string; from: number; at: number; time: number };

export function summaryMessage({ summary, time }: Compaction): AgentMessage {
  const text = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>\n\nThe messages below are newer. Where they differ from the summary, they are right.`;
  return { role: "user", content: [{ type: "text", text }], timestamp: time };
}

const estimate = (messages: AgentMessage[]) => messages.reduce((sum, message) => sum + estimateTokens(message), 0);

/** Context size, from the last reported usage. Usage from before a compaction describes the old context. */
export function contextTokens(history: AgentMessage[], compaction?: Compaction) {
  const from = compaction?.from ?? 0;
  const tail = history.slice(from);
  const visible = thin(tail);
  for (let i = tail.length - 1; i >= (compaction?.at ?? 0) - from; i--) {
    const message = tail[i];
    const used = message.role === "assistant" ? calculateContextTokens(message.usage) : 0;
    if (used <= 0) continue;
    // A checkpoint since then has cleared part of what that usage counted.
    const cleared = estimate(thin(tail.slice(0, i + 1))) - estimate(visible.slice(0, i + 1));
    return Math.max(0, used - cleared) + estimate(visible.slice(i + 1));
  }
  return estimate(visible) + (compaction ? estimateTokens(summaryMessage(compaction)) : 0);
}

/** Index of the first message to keep, or undefined when there is nothing older to summarize. */
export function cutIndex(history: AgentMessage[], from: number, keepRecentTokens: number) {
  const entries = history.map((message, i): SessionEntry => ({
    type: "message", id: String(i), parentId: i ? String(i - 1) : null, timestamp: "", message,
  }));
  const cut = findCutPoint(entries, from, entries.length, keepRecentTokens).firstKeptEntryIndex;
  return cut > from ? cut : undefined;
}

const ARGUMENT_CHARS = 1000;
/** Room for the instructions, the previous summary and the new one. */
const SUMMARY_TOKENS = 40_000;
/** Fewer than measured (about 3.2), so a dense part still fits. */
const CHARS_PER_TOKEN = 2.5;

function clip(value: unknown): unknown {
  if (typeof value === "string")
    return value.length > ARGUMENT_CHARS ? `${value.slice(0, ARGUMENT_CHARS)}… [${value.length - ARGUMENT_CHARS} more characters]` : value;
  if (Array.isArray(value)) return value.map(clip);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clip(item)]));
  return value;
}

/** Pi shortens long tool results for a summary, but not the files and scripts inside tool calls. */
function clipCalls(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant") return message;
  return { ...message, content: message.content.map((part) =>
    part.type === "toolCall" ? { ...part, arguments: clip(part.arguments) as typeof part.arguments } : part) };
}

/** End of the part, starting at `from`, that fits into one summary request. */
function partEnd(messages: AgentMessage[], from: number, contextWindow: number) {
  let room = Math.max(contextWindow - SUMMARY_TOKENS, contextWindow / 2) * CHARS_PER_TOKEN;
  let end = from;
  while (end < messages.length) {
    room -= serializeConversation(convertToLlm([messages[end]])).length;
    if (room < 0 && end > from) break;
    end++;
  }
  return end;
}

/**
 * Summarizes messages with Pi's own compaction prompt, using the first model that works. A history can be larger
 * than the context it came from, because checkpoints cleared part of it. Then each part updates the summary so far.
 */
export async function summarize(
  messages: AgentMessage[],
  previousSummary: string | undefined,
  models: Model<Api>[],
  streamFn: StreamFn,
  signal?: AbortSignal,
  retry?: RetryPolicy,
) {
  const errors: string[] = [];
  const usages: { model: Model<Api>; usage: Usage }[] = [];
  const clipped = messages.map(clipCalls);
  let summary = previousSummary;
  let from = 0;
  for (let i = 0; i < models.length;) {
    const model = models[i];
    const end = partEnd(clipped, from, model.contextWindow);
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const result = await compact(
        {
          firstKeptEntryId: "kept", messagesToSummarize: clipped.slice(from, end), turnPrefixMessages: [], isSplitTurn: false,
          tokensBefore: 0, previousSummary: summary, fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
        },
        model, undefined, undefined, focus, combined, undefined, streamFn,
        undefined, model === models.at(-1) ? retry : undefined, // Trying the next model beats waiting.
      );
      // An aborted request can resolve with an empty summary. Using it would erase the history.
      combined.throwIfAborted();
      if (!result.summary.trim()) throw new Error("empty summary");
      if (result.usage) usages.push({ model, usage: result.usage });
      summary = result.summary.trim();
      from = end;
      if (from >= clipped.length) return { summary, usages };
    } catch (e) {
      signal?.throwIfAborted();
      errors.push(`${model.provider}/${model.id}: ${timeout.aborted ? "timed out" : e instanceof Error ? e.message : e}`);
      i++; // The next model goes on from the parts already summarized.
    }
  }
  throw new Error(errors.join("; "));
}
