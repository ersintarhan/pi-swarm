import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Same shape as the anchors of pi-toolkit's context tool. */
export type Anchor = { name: string; summary: string };

/** Clearing changes earlier messages, which costs the prompt cache once. Below this it isn't worth it. */
const MIN_CLEARED_CHARS = 20_000;
const KEEP_CHARS = 200;
const HEAD_CHARS = 80;
/** Context growth without a checkpoint before the worker is reminded. */
export const REMIND_TOKENS = 40_000;

export function anchorOf(message: AgentMessage): Anchor | undefined {
  if (message.role !== "toolResult" || message.toolName !== "checkpoint" || message.isError) return;
  const anchor = (message.details as { anchor?: Partial<Anchor> } | undefined)?.anchor;
  return typeof anchor?.name === "string" && typeof anchor.summary === "string" ? (anchor as Anchor) : undefined;
}

function clearable(message: AgentMessage) {
  if (message.role !== "toolResult" || anchorOf(message)) return 0;
  return message.content.reduce((sum, part) => sum + (part.type === "image" ? 4800 : part.text.length > KEEP_CHARS ? part.text.length : 0), 0);
}

/** Everything before this index is covered by a checkpoint. */
function clearedUntil(messages: AgentMessage[]) {
  let edge = 0;
  let call = 0;
  let seen = 0; // Clearable characters the model had read when it made the current call.
  let pending = 0;
  messages.forEach((message, i) => {
    if (message.role === "assistant") {
      call = i;
      seen = pending;
    } else if (anchorOf(message)) {
      // Results of the same batch arrived after the summary was written, so they stay.
      if (seen >= MIN_CLEARED_CHARS) {
        edge = call;
        pending -= seen;
        seen = 0;
      }
    } else pending += clearable(message);
  });
  return edge;
}

/**
 * What the model sees after a checkpoint: earlier tool results shrink to a stub and old reasoning goes.
 * Tool calls stay whole, because models copy a shortened call into new files. The input isn't changed.
 */
export function thin(messages: AgentMessage[]): AgentMessage[] {
  const edge = clearedUntil(messages);
  return messages.map((message, i) => {
    if (i >= edge) return message;
    if (message.role === "assistant") {
      const content = message.content.filter((part) => part.type !== "thinking");
      return content.length && content.length < message.content.length ? { ...message, content } : message;
    }
    if (message.role !== "toolResult" || !clearable(message)) return message;
    const content = message.content.map((part) => {
      if (part.type === "image") return { type: "text" as const, text: "[You already saw this image. It was cleared afterwards, when you saved a checkpoint.]" };
      if (part.text.length <= KEEP_CHARS) return part;
      const head = part.text.slice(0, HEAD_CHARS).replace(/\p{Surrogate}$/u, "");
      return { type: "text" as const, text: `${head}…\n[You already read this result in full. The other ${part.text.length - HEAD_CHARS} characters were cleared afterwards, when you saved a checkpoint.]` };
    });
    return { ...message, content };
  });
}
