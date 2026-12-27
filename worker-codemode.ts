import type { AgentTool } from "@earendil-works/pi-agent-core";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { createCodemodeExtension, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";

// Pi lets two scripts run at once in a process, and a worker's script can hold its slot for a whole test run.
const SCRIPT_SLOTS = "14";

type Entry = { type: "custom"; customType: string; data: unknown };
/** Checks a nested call the way the worker's direct calls are checked. Returns why it is refused. */
type Guard = (name: string, args: unknown) => Promise<string | undefined>;

/**
 * Pi's own codemode tool for one worker. Scripts reach only the tools given here, which already carry the worker's
 * directory and limits. Pi's registered codemode tool would run them as the coordinator.
 */
export function workerCodemode(tools: AgentTool<any>[], ctx: ExtensionContext, store: Entry[], guard: Guard): { tool: AgentTool<any>; section: string } {
  process.env.PI_CODEMODE_MAX_WORKERS ??= SCRIPT_SLOTS;
  let definition: ToolDefinition<any, any> | undefined;
  let describe: ((event: unknown) => unknown) | undefined;
  createCodemodeExtension({ mode: "only", models: false })({
    registerTool: (tool: ToolDefinition<any, any>) => { definition = tool; },
    on: (_event: string, handler: typeof describe) => { describe = handler; },
    appendEntry: (customType: string, data: unknown) => { store.push({ type: "custom", customType, data }); },
    getSettings: () => ({}),
    getPendingNamespaces: () => [],
    getActiveTools: () => ["codemode", ...tools.map((tool) => tool.name)],
    getAllTools: () => tools.map((tool) => ({ ...tool, exposure: "direct" })),
  } as unknown as ExtensionAPI);
  if (!definition || !describe) throw new Error("This Pi version has no codemode for workers");
  const sections: Record<string, string> = {};
  describe({ systemPromptOptions: { sections } });
  const { name, label, description, parameters, constrainedSampling, execute } = definition;
  let calls = 0;
  const context = (id: string): Partial<ExtensionToolContext> => ({
    cwd: ctx.cwd,
    tools,
    sessionManager: { getBranch: () => store, getSessionId: () => ctx.sessionManager.getSessionId() } as unknown as ExtensionContext["sessionManager"],
    async executeTool(name, input, options) {
      const toolCall = { type: "toolCall" as const, id: `${id}/${++calls}`, name, arguments: (input ?? {}) as ToolCall["arguments"] };
      const failed = (text: string) => ({ toolCall, result: { content: [{ type: "text" as const, text }], details: undefined }, isError: true });
      try {
        const tool = tools.find((tool) => tool.name === name);
        if (!tool) return failed(`Tool ${name} not found`);
        const args = validateToolArguments(tool, { ...toolCall, arguments: (tool.prepareArguments?.(toolCall.arguments) ?? toolCall.arguments) as ToolCall["arguments"] });
        const refused = await guard(name, args);
        if (refused) return failed(refused);
        options?.signal?.throwIfAborted();
        const result = await tool.execute(toolCall.id, args, options?.signal, options?.onUpdate);
        return { toolCall, result, isError: !!(result as { isError?: boolean }).isError };
      } catch (e) {
        return failed(e instanceof Error ? e.message : String(e));
      }
    },
  });
  return {
    section: sections.codemode ?? "",
    tool: {
      name, label, description, parameters, constrainedSampling,
      executionMode: "sequential",
      execute: (id, args, signal, onUpdate) => execute(id, args, signal, onUpdate, context(id) as ExtensionToolContext),
    } as AgentTool<any>,
  };
}
