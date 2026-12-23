import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, RetryPolicy } from "@earendil-works/pi-ai";
import { thin } from "./checkpoint.ts";
import { calculateContextTokens, compact, estimateTokens, findCutPoint, type SessionEntry } from "@earendil-works/pi-coding-agent";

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

/** Summarizes messages with Pi's own compaction prompt, using the first model that works. */
export async function summarize(
  messages: AgentMessage[],
  previousSummary: string | undefined,
  models: Model<Api>[],
  streamFn: StreamFn,
  signal?: AbortSignal,
  retry?: RetryPolicy,
) {
  const errors: string[] = [];
  for (const model of models) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const { summary, usage } = await compact(
        {
          firstKeptEntryId: "kept", messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false,
          tokensBefore: 0, previousSummary, fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
        },
        model, undefined, undefined, focus, combined, undefined, streamFn,
        undefined, model === models.at(-1) ? retry : undefined, // Trying the next model beats waiting.
      );
      // An aborted request can resolve with an empty summary. Using it would erase the history.
      combined.throwIfAborted();
      if (!summary.trim()) throw new Error("empty summary");
      return { summary: summary.trim(), usage, model };
    } catch (e) {
      signal?.throwIfAborted();
      errors.push(`${model.provider}/${model.id}: ${timeout.aborted ? "timed out" : e instanceof Error ? e.message : e}`);
    }
  }
  throw new Error(errors.join("; "));
}
