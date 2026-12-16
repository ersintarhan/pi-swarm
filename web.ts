import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import { observer } from "./board.ts";
import { readFrame } from "./overview.ts";
import type { Swarm } from "./swarm.ts";

export type StartWebOptions = { port?: number; token?: string };
export type WebServer = { url: string; port: number; token: string; update(): void; close(): Promise<void> };
type Source = Pick<Swarm, "board" | "overview" | "overviewDir">;

const assets = new Map([
  ["", ["index.html", "text/html"]],
  ["app.js", ["app.js", "text/javascript"]],
  ["style.css", ["style.css", "text/css"]],
]);
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const closeHeaders = { ...headers, Connection: "close" };

// Public posts can themselves include local paths. Remove screenshot declarations,
// code blocks, shell transcripts and obvious absolute paths even from derived titles/notes.
function display(text: string) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/```[\s\S]*?(?:```|$)/g, "[…]")
    .replace(/@coordinator\s+Paused:[\s\S]*/i, "@coordinator Paused")
    .replace(/Screenshot:[^\n]*/gi, "[Screenshot]")
    .replace(/([`"'])(?:[a-z]:[\\/]|\\\\|~?\/)[^\n]*?\1/gi, "[…]")
    .replace(/^\s*(?:\$ |(?:bash|sh|cmd|powershell)\s).*/gim, "[…]")
    .replace(/(?<![\w/])(?:[a-z]:[\\/]|\\\\|~?\/)[^\s`"'<>]+/gi, "[…]")
    .replace(/[^\S\n]+/g, " ").replace(/[\p{Cf}\p{Cc}]/gu, (c) => c === "\n" ? c : "");
}

function snapshot(source: Source, frameUrl: (path: string, seq: number) => string) {
  const { board } = source;
  const { view } = source.overview();
  const frames = view.reel.frames.map(({ path, caption, seq }) => ({ url: frameUrl(path, seq), caption, seq }));
  const members = board.roster.map(({ name, state, group }) => {
    const current = view.workstreams.find((w) => w.owners.includes(name))?.state;
    const stage = current === "active" ? "working" : !current || current === "queued" ? "waiting" : current;
    return { name, state, stage, group, observer: observer(name) };
  });
  const totalPosts = Math.max(0, board.posts.length - board.taskAfter);
  const posts = board.posts.slice(board.taskAfter).slice(-80).map(({ id, author, body, time, to, stage, brief, final }) => ({
    id,
    author,
    body: Array.from(body).slice(0, 1000).join(""),
    time,
    to,
    stage,
    ...(brief ? { brief: true } : {}),
    ...(final ? { final: true } : {}),
  }));
  const links = new Map<string, { from: string; to: string; count: number }>();
  for (const post of posts) {
    for (const to of post.to) {
      const from = post.author;
      if (from === to) continue;
      const key = `${from}:${to}`;
      const edge = links.get(key) ?? { from, to, count: 0 };
      edge.count++;
      links.set(key, edge);
    }
  }
  const meta = { totalPosts, shownPosts: posts.length, stopped: board.done, completed: board.completed };
  // This model is built from scratch from the public projection, never the raw Board or member objects.
  const data = { view: { ...view, reel: { frames } }, members, posts, edges: [...links.values()], meta };
  return JSON.stringify(data, (_, v) => typeof v === "string" ? display(v) : v);
}

async function listenOn(
  handler: RequestListener,
  port: number,
  onPort: (boundPort: number) => void,
): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  try {
    const boundPort = await new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("No local dashboard address"));
          return;
        }
        onPort(address.port);
        resolve(address.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
    return { server, port: boundPort };
  } catch (error) {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    throw error;
  }
}

export async function startWeb(source: Source, options?: StartWebOptions): Promise<WebServer> {
  const token = options?.token && /^[a-f0-9]{48}$/.test(options.token) ? options.token : randomBytes(24).toString("hex");
  const prefix = `/${token}/`;
  const frameUrl = (path: string, seq: number) =>
    `image-${createHmac("sha256", prefix).update(`${seq}:${path}`).digest("hex").slice(0, 32)}`;
  const streams = new Set<ServerResponse>();
  let previous = "";
  let message = "";
  let pending: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let host = "";

  function send(res: ServerResponse, data: string) {
    // Don't let a stalled browser accumulate snapshots on the Pi process.
    if (res.writableLength > 512 * 1024) res.destroy();
    else res.write(data);
  }

  function refresh() {
    const json = snapshot(source, frameUrl);
    const key = json.replace(/"updated_at":"[^"]*"/, "");
    if (key === previous) return;
    previous = key;
    message = `data: ${json}\n\n`;
    for (const stream of streams) send(stream, message);
  }

  function subscribe(res: ServerResponse) {
    refresh();
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8" });
    streams.add(res);
    res.once("close", () => streams.delete(res));
    send(res, message);
  }

  function serveImage(route: string, res: ServerResponse) {
    // No filesystem path is taken from a request. Only current, server-indexed frames are accessible.
    const frame = source.overview().view.reel.frames.find((f) => frameUrl(f.path, f.seq) === route);
    const image = frame && source.overviewDir && readFrame(frame.path, source.overviewDir);
    if (!image) return res.writeHead(404, closeHeaders).end();
    res.writeHead(200, { ...closeHeaders, "Content-Type": image.type }).end(image.bytes);
  }

  const handleRequest: RequestListener = (req, res) => {
    const { origin, "sec-fetch-site": site } = req.headers;
    if (!host || req.headers.host !== host || (origin !== undefined && origin !== `http://${host}`) ||
        (site !== undefined && site !== "same-origin" && site !== "none"))
      return res.writeHead(403, closeHeaders).end();
    if (req.method !== "GET") return res.writeHead(405, { ...closeHeaders, Allow: "GET" }).end();
    if (req.url === "/favicon.ico") return res.writeHead(204, closeHeaders).end();
    if (!req.url?.startsWith(prefix)) return res.writeHead(404, closeHeaders).end();
    const route = req.url.slice(prefix.length);
    if (route === "favicon.ico") return res.writeHead(204, closeHeaders).end();
    if (route === "events") return subscribe(res);
    if (route.startsWith("image-")) return serveImage(route, res);
    const asset = assets.get(route);
    if (!asset) return res.writeHead(404, closeHeaders).end();
    try {
      const body = readFileSync(new URL(`./web/${asset[0]}`, import.meta.url));
      res.writeHead(200, { ...closeHeaders, "Content-Type": `${asset[1]}; charset=utf-8` }).end(body);
    } catch {
      res.writeHead(500, closeHeaders).end();
    }
  };

  const preferredPort =
    typeof options?.port === "number" && Number.isInteger(options.port) && options.port > 0 && options.port <= 65535
      ? options.port
      : 0;
  const setPort = (boundPort: number) => {
    host = `127.0.0.1:${boundPort}`;
  };
  let bound: { server: Server; port: number };
  if (preferredPort > 0) {
    try {
      bound = await listenOn(handleRequest, preferredPort, setPort);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EADDRINUSE" && code !== "EACCES") throw error;
      bound = await listenOn(handleRequest, 0, setPort);
    }
  } else {
    bound = await listenOn(handleRequest, 0, setPort);
  }
  const { server, port } = bound;
  server.unref();
  const heartbeat = setInterval(() => {
    for (const stream of streams) send(stream, ": ping\n\n");
  }, 15_000).unref();

  return {
    url: `http://${host}${prefix}`,
    port,
    token,
    update() {
      if (closing || pending || !streams.size) return;
      pending = setTimeout(() => {
        pending = undefined;
        if (streams.size) refresh();
      }, 50).unref();
    },
    close() {
      if (closing) return closing;
      clearInterval(heartbeat);
      clearTimeout(pending);
      closing = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const stream of streams) stream.end();
      streams.clear();
      server.closeAllConnections();
      return closing;
    },
  };
}
