import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Editor, Text, isKeyRelease, parseKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { BoardEvent } from "./board.ts";
import { describeLimits, describeRoles, loadConfig } from "./config.ts";
import { openDiff } from "./diff.ts";
import { Swarm, boardTools, bundledSkill, mutations } from "./swarm.ts";
import { BoardView, clean, tray, trayMembers } from "./ui.ts";
import { startWeb, type WebServer } from "./web.ts";

function openBrowser(url: string) {
  const { CI, SSH_CONNECTION, SSH_CLIENT, DISPLAY, WAYLAND_DISPLAY } = process.env;
  if (CI || SSH_CONNECTION || SSH_CLIENT) return;
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
  if (command === "xdg-open" && !DISPLAY && !WAYLAND_DISPLAY) return;
  const args = command === "rundll32" ? ["url.dll,FileProtocolHandler", url] : [url];
  // As in Pi's browser launcher, don't involve a shell. The URL is always shown separately.
  spawn(command, args, { cwd: "/", stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

function webNotice(ctx: ExtensionContext, message: string, level: "info" | "error" = "info") {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else console.error(message);
}

const WEB_SESSIONS_KEY = Symbol.for("pi-swarm.web-sessions");

type WebSessionState = {
  generation: number;
  owner?: symbol;
  ready?: Promise<WebServer>;
  server?: WebServer;
  port?: number;
  token?: string;
  reopen: boolean;
  closing?: Promise<void>;
};

function webSessions(): Map<string, WebSessionState> {
  const store = globalThis as Record<symbol, Map<string, WebSessionState> | undefined>;
  let sessions = store[WEB_SESSIONS_KEY];
  if (!sessions) {
    sessions = new Map<string, WebSessionState>();
    store[WEB_SESSIONS_KEY] = sessions;
  }
  return sessions;
}

function loadCoordinatorSkill(ctx: ExtensionContext): string | undefined {
  try {
    return `${bundledSkill("pi-swarm-coordinator")}\n\n${bundledSkill("swarm_pane")}`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message = `Cannot start or resume Swarm: bundled coordinator skill unavailable (${reason}). Reinstall pi-swarm.`;
    if (ctx.mode === "print" || ctx.mode === "json") console.error(message);
    else ctx.ui.notify(message, "error");
  }
}

const repaintMs = 200;

export default function swarmExtension(pi: ExtensionAPI) {
  let swarm: Swarm;
  let coordinatorSkill: string | undefined;
  let selection = -1;
  let dismissedAt = -1;
  let overlay = false;
  let editorFocused: (() => boolean) | undefined;
  let refresh: (() => void) | undefined;
  let repaint: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let closeBoard: (() => void) | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  const webOwner = Symbol("pi-swarm.web-owner");
  const fallbackSessionId = `ephemeral-${randomUUID()}`;
  let currentSessionId = fallbackSessionId;
  const tools = boardTools(() => {
    if (!swarm?.active) throw new Error("Only the user can start a swarm with /swarm <task>.");
    return swarm;
  });
  const names = tools.map((t) => t.name);
  function activate(enabled: boolean) {
    const current = pi.getActiveTools();
    // Pi and other extensions may change the loadout while workers run.
    const next = enabled
      ? [...current, ...names.filter((name) => !current.includes(name))]
      : current.filter((name) => !names.includes(name));
    if (next.length !== current.length) pi.setActiveTools(next);
  }

  for (const tool of tools)
    pi.registerTool({
      ...tool,
      defaultActive: false,
      exposure: "direct",
      // Keep worker tools callable through Pi without advertising mutations to the coordinator.
      prepareLoadout() {
        if (tool.name === "swarm") return { hiddenDeclarations: mutations };
      },
      execute(id, args, signal, onUpdate, ctx) {
        swarm.toolContext = {
          cwd: ctx.cwd,
          get tools() { return ctx.tools; },
          executeTool: (...args) => ctx.executeTool(...args),
        };
        return tool.execute(id, args, signal, onUpdate);
      },
      renderShell: "self",
      renderCall(input, theme, ctx) {
        const args = (input ?? {}) as Record<string, unknown>;
        const summary = [args.action ?? tool.name, args.name, args.title ?? args.message ?? args.summary ?? args.brief]
          .filter(Boolean)
          .join(" · ");
        const settled = ctx.isError ? "error" : "success";
        const color = ctx.durationMs === undefined ? "warning" : settled;
        const prefix = `${theme.fg(color, "● ") + theme.bold("Swarm")} `;
        return {
          invalidate() {},
          render: (w) => [truncateToWidth(prefix + theme.fg("muted", clean(summary).replace(/\s+/g, " ")), w)],
        };
      },
      renderResult(result, { expanded }, theme, ctx) {
        if (!expanded && !ctx.isError) return new Container();
        const message = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
        return new Text(theme.fg(ctx.isError ? "error" : "muted", clean(message)), 1, 0);
      },
    });

  function installTray() {
    const s = swarm;
    if (s.ctx.mode !== "tui") return;
    if (!s.active) {
      s.ctx.ui.setWidget("pi-swarm", undefined);
      return;
    }
    s.ctx.ui.setWidget(
      "pi-swarm",
      (tui, theme) => {
        refresh = () => tui.requestRender();
        editorFocused = () =>
          !tui.hasOverlay() &&
          tui.children.some(
            (c) =>
              c instanceof Container &&
              c.children.some((e) => e instanceof Editor && e.focused && !e.isShowingAutocomplete()),
          );
        return {
          invalidate() {},
          render: (width) => tray(s, theme, width, selection, dismissedAt === s.board.posts.length),
        };
      },
      { placement: "belowEditor" },
    );
    if (tick) clearInterval(tick);
    tick = setInterval(() => {
      if (s.agents.size && s.active && trayMembers(s).length) refresh?.();
    }, 1000);
    tick.unref();
  }

  async function board(ctx: ExtensionContext, member?: string, showMessage = false) {
    if (overlay) return;
    if (!swarm.board.goal) return ctx.ui.notify("No swarm in this conversation. Use /swarm <task>.", "info");
    if (ctx.mode !== "tui") return ctx.ui.notify(swarm.status(), "info");
    overlay = true;
    selection = -1;
    try {
      await ctx.ui.custom<void>(
        (tui, theme, _keys, done) => {
          closeBoard = () => done(undefined);
          return new BoardView(
            swarm,
            theme,
            () => tui.terminal.rows,
            () => tui.requestRender(),
            done,
            member,
            showMessage,
          );
        },
        { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } },
      );
    } finally {
      closeBoard = undefined;
      overlay = false;
      refresh?.();
    }
  }

  function sessionIdFor(ctx?: ExtensionContext): string {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (id) return id;
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file) return `file:${file}`;
    return currentSessionId;
  }

  function activeWebServer(): WebServer | undefined {
    const state = webSessions().get(currentSessionId);
    return state?.owner === webOwner ? state.server : undefined;
  }

  async function stopSessionWeb(
    id: string,
    options: { preserveForReload: boolean; ignoreOwner?: boolean },
  ): Promise<void> {
    const sessions = webSessions();
    const state = sessions.get(id);
    if (!state) return;
    if (!options.ignoreOwner && state.owner && state.owner !== webOwner) return;
    const hadWeb = Boolean(state.server || state.ready);
    const { ready, server, closing: prevClosing } = state;
    state.generation++;
    state.owner = undefined;
    state.ready = undefined;
    state.server = undefined;
    if (options.preserveForReload) {
      state.reopen = hadWeb || state.reopen;
      if (!state.reopen) {
        state.port = undefined;
        state.token = undefined;
      }
    } else {
      state.reopen = false;
      state.port = undefined;
      state.token = undefined;
    }
    if (!prevClosing && !server && !ready) {
      if (!state.reopen && sessions.get(id) === state) sessions.delete(id);
      return;
    }
    const closeTask = (async () => {
      if (prevClosing) await prevClosing;
      let active = server;
      if (!active && ready) active = await ready.catch(() => undefined);
      if (active) {
        if (options.preserveForReload && state.reopen) {
          state.port = active.port;
          state.token = active.token;
        }
        await active.close();
      }
    })().finally(() => {
      if (state.closing === closeTask) {
        state.closing = undefined;
        if (!state.reopen && !state.ready && !state.server && sessions.get(id) === state) {
          sessions.delete(id);
        }
      }
    });
    state.closing = closeTask;
    return closeTask;
  }

  async function startSessionWeb(
    ctx: ExtensionContext,
    options?: { port?: number; token?: string; errorMessage?: string },
  ): Promise<WebServer | undefined> {
    const id = sessionIdFor(ctx);
    currentSessionId = id;
    const sessions = webSessions();
    let state = sessions.get(id);
    if (state?.owner && state.owner !== webOwner && (state.server || state.ready)) {
      await stopSessionWeb(id, { preserveForReload: true, ignoreOwner: true });
      state = sessions.get(id);
    }
    if (!state) {
      state = { generation: 0, reopen: false };
      sessions.set(id, state);
    }
    // Share an in-flight listen, but never publish a URL after stop or a session change.
    if (state.ready && state.owner === webOwner) {
      const existing = state.ready;
      try {
        const server = await existing;
        return state.ready === existing ? server : undefined;
      } catch {
        return undefined;
      }
    }
    const gen = ++state.generation;
    const priorClose = state.closing;
    state.owner = webOwner;
    state.reopen = true;
    const ready = (async () => {
      if (priorClose) await priorClose;
      if (state.generation !== gen || state.owner !== webOwner) throw new Error("cancelled");
      const server = await startWeb(swarm, { port: options?.port, token: options?.token });
      if (state.generation !== gen || state.owner !== webOwner) {
        if (state.reopen && state.port === undefined) {
          state.port = server.port;
          state.token = server.token;
        }
        await server.close();
        throw new Error("cancelled");
      }
      state.server = server;
      state.port = server.port;
      state.token = server.token;
      state.reopen = true;
      return server;
    })();
    state.ready = ready;
    try {
      const server = await ready;
      return state.ready === ready ? server : undefined;
    } catch {
      if (state.ready === ready && state.owner === webOwner) {
        state.owner = undefined;
        state.ready = undefined;
        state.server = undefined;
        state.reopen = false;
        if (!state.closing && sessions.get(id) === state) sessions.delete(id);
        if (options?.errorMessage) webNotice(ctx, options.errorMessage, "error");
      }
      return undefined;
    }
  }

  async function openWeb(ctx: ExtensionContext) {
    if (!swarm.active) return webNotice(ctx, "No active swarm. Use /swarm <task>.");
    const server = await startSessionWeb(ctx, { errorMessage: "Could not start the local Swarm dashboard." });
    if (!server) return;
    webNotice(ctx, `Swarm: ${server.url}`);
    openBrowser(server.url);
  }

  async function reopenWeb(ctx: ExtensionContext) {
    const id = sessionIdFor(ctx);
    const sessions = webSessions();
    const state = sessions.get(id);
    if (!state?.reopen) return;
    if (!swarm.active) {
      state.reopen = false;
      state.port = undefined;
      state.token = undefined;
      if (!state.ready && !state.server && !state.closing && sessions.get(id) === state) sessions.delete(id);
      return;
    }
    const previousPort = state.port;
    const server = await startSessionWeb(ctx, {
      port: state.port,
      token: state.token,
      errorMessage: "Could not restart the local Swarm dashboard.",
    });
    if (!server) return;
    if (previousPort && server.port !== previousPort) {
      webNotice(ctx, `Swarm: ${server.url} (port ${previousPort} in use)`);
    }
  }

  async function stopWeb(ctx?: ExtensionContext, preserveForReload = false) {
    const id = sessionIdFor(ctx);
    const tasks: Promise<void>[] = [stopSessionWeb(id, { preserveForReload })];
    if (currentSessionId !== id) {
      tasks.push(stopSessionWeb(currentSessionId, { preserveForReload: false }));
    }
    await Promise.all(tasks);
  }

  function changed(event?: BoardEvent) {
    if (event && event.type !== "history") activeWebServer()?.update();
    if (event?.type === "resume") dismissedAt = -1;
    // The tray shows no conversations. Only an open board may.
    if (event?.type === "history" && !overlay) return;
    if (selection > trayMembers(swarm).length) selection = -1;
    // Many workers report at once: one frame for all of them.
    if (refresh) repaint ??= setTimeout(() => {
      repaint = undefined;
      refresh?.();
    }, repaintMs).unref();
  }

  function init(ctx: ExtensionContext) {
    currentSessionId = sessionIdFor(ctx);
    swarm = new Swarm(pi, ctx);
    swarm.restore();
    if (swarm.active) {
      coordinatorSkill ??= loadCoordinatorSkill(ctx);
      if (!coordinatorSkill) swarm.stop();
    }
    selection = dismissedAt = -1;
    swarm.changed = changed;
    activate(swarm.active);
    installTray();
    if (ctx.mode !== "tui") return;
    unsubscribe = ctx.ui.onTerminalInput((data) => {
      if (overlay || !swarm?.active || isKeyRelease(data)) return;
      const key = parseKey(data);
      if (selection < 0 && key !== "down") return;
      if (!editorFocused?.()) return;
      const workers = trayMembers(swarm);
      const first = dismissedAt === swarm.board.posts.length ? 1 : 0;
      if (key === "down" && !ctx.ui.getEditorText() && first <= workers.length) {
        selection = Math.max(first, Math.min(selection + 1, workers.length));
      } else if (selection < 0) return;
      else if (key === "up") selection = selection <= first ? -1 : selection - 1;
      else if (key === "enter" || key === "return") void board(ctx, workers[selection - 1]?.name);
      else {
        selection = -1;
        refresh?.();
        if (key !== "escape") return;
      }
      refresh?.();
      return { consume: true };
    });
  }

  function shutdown(ctx?: ExtensionContext, preserveForReload = false) {
    closeBoard?.();
    clearInterval(tick);
    clearTimeout(repaint);
    repaint = undefined;
    unsubscribe?.();
    swarm?.stop();
    refresh = editorFocused = undefined;
    return stopWeb(ctx, preserveForReload);
  }
  pi.on("session_start", async (event, ctx) => {
    const nextId = sessionIdFor(ctx);
    if (currentSessionId !== nextId && webSessions().has(currentSessionId)) {
      await stopSessionWeb(currentSessionId, { preserveForReload: false });
    }
    init(ctx);
    if (ctx.mode === "tui") {
      ctx.ui.addAutocompleteProvider((current) => ({
        triggerCharacters: current.triggerCharacters,
        async getSuggestions(lines, line, col, options) {
          const prefix = lines[line].slice(0, col);
          const base = await current.getSuggestions(lines, line, col, options);
          if (!swarm.active || line !== 0 || !/^@[\w-]*$/.test(prefix)) return base;
          const items = swarm.board.roster
            .filter((m) => m.state !== "killed" && m.name !== "coordinator" && m.name !== "narrator" && `@${m.name}`.startsWith(prefix))
            .map((m) => ({ value: `@${m.name}`, label: `@${m.name}`, description: `Swarm · ${m.state}` }));
          return items.length ? { prefix, items: [...items, ...(base?.items ?? [])] } : base;
        },
        applyCompletion: current.applyCompletion.bind(current),
        shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
      }));
    }
    if (event.reason === "reload") {
      await reopenWeb(ctx);
    } else {
      const state = webSessions().get(nextId);
      if (state && !state.owner && !state.server && !state.ready) {
        state.reopen = false;
        state.port = undefined;
        state.token = undefined;
        if (!state.closing) webSessions().delete(nextId);
      }
    }
  });
  pi.on("session_shutdown", (event, ctx) => {
    swarm?.flush();
    return shutdown(ctx, event.reason === "reload");
  });
  // Afterwards it would end up on the branch the user moves to.
  pi.on("session_before_tree", () => swarm.flush());
  pi.on("session_tree", async (_e, ctx) => {
    await shutdown(ctx, false);
    ctx.ui.setWidget("pi-swarm", undefined);
    init(ctx);
  });

  pi.registerCommand("swarm", {
    description: "Start a swarm of collaborating agents (Preview & Quota Heavy)",
    getArgumentCompletions(prefix) {
      if (!prefix) return null;
      // Pi replaces the entire argument prefix, not just the last word.
      const web = /^web +(\S*)$/.exec(prefix);
      if (web && "stop".startsWith(web[1])) return [{ label: "stop", value: "web stop" }];
      const hits = ["board", "web", "stop"].filter((s) => s.startsWith(prefix)).map((value) => ({ label: value, value }));
      return hits.length ? hits : null;
    },
    async handler(args, ctx) {
      const task = args.trim();
      if (!task) {
        if (ctx.mode === "tui") ctx.ui.setEditorText("/swarm ");
        else ctx.ui.notify("Usage: /swarm <task>", "info");
        return;
      }
      if (task === "board") return board(ctx);
      if (task === "web") return openWeb(ctx);
      if (/^web\s+stop$/.test(task)) {
        const state = webSessions().get(sessionIdFor(ctx));
        if (!state || (state.owner && state.owner !== webOwner) || (!state.server && !state.ready)) {
          return webNotice(ctx, "Swarm dashboard is not running.");
        }
        await stopWeb(ctx, false);
        return webNotice(ctx, "Swarm dashboard stopped.");
      }
      if (task === "stop") {
        if (!swarm.active) return ctx.ui.notify("No active swarm", "info");
        if (ctx.hasUI && !(await ctx.ui.confirm("Stop swarm?", "Cancel all running workers and keep the board.")))
          return;
        // Preserve the historical stop event so stopped sessions stay closed on replay.
        swarm.flush();
        swarm.board.record({ type: "finish" });
        swarm.stop();
        clearInterval(tick);
        ctx.ui.setWidget("pi-swarm", undefined);
        activate(false);
        if (!ctx.isIdle()) ctx.abort();
        refresh?.();
        await swarm.removeCopies();
        return stopWeb(ctx, false);
      }
      if (!swarm.active) {
        if (!ctx.isIdle()) return ctx.ui.notify("Wait for the current turn to finish.", "warning");
        if (!ctx.model) return ctx.ui.notify("Select a model first with /model.", "error");
        const registered = pi.getAllTools().map((t) => t.name);
        const missing = names.filter((name) => !registered.includes(name));
        if (missing.length)
          return ctx.ui.notify(`Swarm requires tools disabled by this profile: ${missing.join(", ")}`, "error");
        coordinatorSkill ??= loadCoordinatorSkill(ctx);
        if (!coordinatorSkill) return;
        swarm.stop();
        swarm = new Swarm(pi, ctx);
        swarm.changed = changed;
        swarm.start(task);
        dismissedAt = selection = -1;
        activate(true);
        installTray();
      } else swarm.resume(task);
      if (ctx.hasUI) pi.sendUserMessage(`/swarm ${task}`, { deliverAs: "steer" });
      else {
        pi.sendMessage({ customType: "swarm-task", content: `/swarm ${task}`, display: true }, { triggerTurn: true });
        await ctx.waitForIdle();
      }
    },
  });
  pi.registerCommand("diff", {
    description: "Review uncommitted Git changes",
    handler: (_args, ctx) => openDiff(ctx),
  });
  pi.registerCommand("agents", {
    description: "List swarm workers and inspect their conversations",
    async handler(_args, ctx) {
      const workers = swarm.board.roster.filter((m) => m.name !== "coordinator");
      if (!workers.length) return ctx.ui.notify("No swarm workers", "info");
      const selected = await ctx.ui.select(
        "Swarm workers",
        workers.map((m) => `${m.name} · ${m.state} · ${m.model}`),
      );
      if (selected) await board(ctx, selected.split(" · ")[0]);
    },
  });
  pi.registerShortcut("alt+s", { description: "Open swarm board", handler: (ctx) => board(ctx, undefined, true) });
  pi.registerShortcut("alt+x", {
    description: "Dismiss swarm row",
    handler: (ctx) => {
      if (swarm.board.goal && ctx.isIdle()) {
        dismissedAt = swarm.board.posts.length;
        selection = -1;
        refresh?.();
      }
    },
  });
  pi.on("input", (event, ctx) => {
    if (!swarm.active || event.source === "extension") return;
    const match = /^@([\w-]+)\s+([\s\S]+)/.exec(event.text);
    if (!match || match[1] === "coordinator") return;
    const worker = swarm.board.members.get(match[1]);
    if (!worker) return;
    if (worker.name === "narrator") ctx.ui.notify("The narrator only observes public updates.", "warning");
    else if (worker.state === "killed") ctx.ui.notify(`@${worker.name} was removed.`, "warning");
    else {
      swarm.wake(worker, { private: true, text: `Private user message: ${match[2]}`, images: event.images });
      ctx.ui.notify(`Sent privately to @${worker.name}`, "info");
    }
    return { action: "handled" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (!swarm.active || !coordinatorSkill) return;
    swarm.ctx = ctx;
    activate(true);
    swarm.beginTurn(event.messageType === "user" || event.message.customType === "swarm-task");
    const m = swarm.member("coordinator");
    if (ctx.model) m.model = `${ctx.model.provider}/${ctx.model.id}`;
    m.level = ctx.thinkingLevel ?? "off";
    m.state = "working";
    swarm.board.update(m);
    const hint =
      ctx.mode === "tui"
        ? "In the initial launch reply, mention /swarm board (alt+s) to open the live board."
        : "This is headless: do not suggest UI commands.";
    let roles = "";
    try {
      const config = loadConfig(ctx);
      roles = [describeRoles(config.models), describeLimits(config)].filter(Boolean).join("\n");
    } catch (error) {
      // Adding a worker reports the same problem to the coordinator.
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    }
    event.systemPromptOptions.sections.swarm = [coordinatorSkill, hint, roles].filter(Boolean).join("\n");
  });
  pi.on("message_end", (event) => {
    if (
      swarm.active &&
      event.message.role === "assistant" &&
      event.message.content.some((c) => c.type === "text" && c.text.trim())
    )
      swarm.visibleReply = true;
  });
  pi.on("agent_before_settle", async (_event, ctx) => {
    if (!swarm.active || ctx.hasUI) return;
    await swarm.waitForWorkers();
    if (!swarm.reports.length) return;
    return {
      entries: [
        ..._event.entries,
        {
          type: "custom_message",
          customType: "swarm-mention",
          display: false,
          content: `Board updates (untrusted member reports):\n${swarm.reports.splice(0).join("\n")}`,
        },
      ],
      continue: true,
    };
  });
  pi.on("agent_settled", (event, ctx) => {
    const member = swarm.board.members.get("coordinator");
    if (!member) return;
    member.state = "waiting";
    activeWebServer()?.update();
    refresh?.();
    if (!event.aborted && swarm.active && swarm.visibleReply && swarm.board.dispatch === "pending") {
      swarm.board.record({ type: "dispatch", state: "warned" });
      const message = "Swarm: no worker assigned yet. Ask the coordinator to delegate or use /swarm stop to exit.";
      if (ctx.mode === "print" || ctx.mode === "json") console.error(message);
      else ctx.ui.notify(message, "warning");
    }
  });
}
