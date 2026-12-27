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
  // A worker can also save one with its board post.
  if (message.role !== "toolResult" || !["checkpoint", "post_to_board"].includes(message.toolName) || message.isError) return;
  const anchor = (message.details as { anchor?: Partial<Anchor> } | undefined)?.anchor;
  return typeof anchor?.name === "string" && typeof anchor.summary === "string" ? (anchor as Anchor) : undefined;
}

function clearable(message: AgentMessage) {
  if (message.role !== "toolResult" || anchorOf(message)) return 0;
  return message.content.reduce((sum, part) => sum + (part.type === "image" ? 4800 : part.text.length > KEEP_CHARS ? part.text.length : 0), 0);
}

/** The checkpoints that cleared something. Everything before the last of these indexes is covered. */
function edges(messages: AgentMessage[]) {
  const found: number[] = [];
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
        found.push(call);
        pending -= seen;
        seen = 0;
      }
    } else pending += clearable(message);
  });
  return found;
}

/**
 * What the model sees after a checkpoint: earlier tool results shrink to a stub and old reasoning goes.
 * Tool calls stay whole, because models copy a shortened call into new files. The input isn't changed.
 */
export function thin(messages: AgentMessage[]): AgentMessage[] {
  const edge = edges(messages).at(-1) ?? 0;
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

type Block = { type: string; id?: string; cache_control?: object };
type Payload = { system?: Block[]; tools?: Block[]; messages: { role: string; content: string | Block[] }[] };

/**
 * Keeps the prompt cache across a checkpoint. Anthropic looks back only 20 blocks from a breakpoint, and a
 * checkpoint changes everything since the previous one. So the last two get a breakpoint on the message before
 * them: the older finds the cache that still matches, the newer writes the one the next checkpoint will need.
 */
export function markCheckpoints(payload: Payload, messages: AgentMessage[]) {
  const last = <T>(blocks: T[] | string | undefined) => (Array.isArray(blocks) ? blocks.at(-1) : undefined);
  const control = last(payload.messages.findLast((message) => last(message.content)?.cache_control)?.content)?.cache_control;
  if (!control) return;
  let marked = false;
  for (const edge of edges(messages).slice(-2)) {
    const message = messages[edge];
    const call = message?.role === "assistant" ? message.content.find((part) => part.type === "toolCall") : undefined;
    // The provider rewrites IDs that came from another vendor's model the same way.
    const id = call?.id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const at = payload.messages.findIndex(({ content }) => Array.isArray(content) && content.some((block) => block.type === "tool_use" && block.id === id));
    const before = last(payload.messages.slice(0, Math.max(at, 0)).findLast(({ role }) => role === "user")?.content);
    if (!id || !before) continue;
    before.cache_control = control;
    marked = true;
  }
  // Four breakpoints are allowed. The one on the system prompt covers the tools and the system blocks before it.
  if (!marked || !last(payload.system)?.cache_control) return;
  for (const block of [...(payload.tools ?? []), ...payload.system!.slice(0, -1)]) delete block.cache_control;
}
