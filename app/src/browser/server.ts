// The loopback API of the browser process. Its callers are SCOPE's own API and web servers, never a web page:
// the pages open in this very browser can reach 127.0.0.1, so any request that says where it came from is refused.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isLoopbackHost } from "../../web/src/lib/origin-guard.ts";
import type { Frame } from "./protocol.ts";
import { AgentActions } from "./agent.ts";
import { applyOwnerInput } from "./apply-input.ts";
import { BrowserError, type BrowserHost } from "./host.ts";
import { LiveView } from "./live-view.ts";

/** A resume sent to be attached is the largest request. */
const MAX_BODY_BYTES = 10_000_000;

type Handler = (body: Record<string, unknown>) => Promise<unknown>;

export function buildBrowserServer(host: BrowserHost, agent = new AgentActions(host)): Server {
  const view = new LiveView(host);
  const routes: Record<string, Handler> = {
    "GET /state": async () => ({ tabs: await host.tabs(), question: host.question }),
    "POST /goto": async (body) => host.goto(String(body.url ?? "")),
    "POST /input": async (body) => applyOwnerInput(host, body),
  };

  return createServer(async (req, res) => {
    try {
      if (req.headers.origin || req.headers["sec-fetch-site"] || !isLoopbackHost(req.headers.host)) throw new BrowserError("this server answers SCOPE only", 403);
      if (req.method === "GET" && req.url === "/events") return stream(host, view, res);
      const action = req.method === "POST" ? /^\/agent\/(\w+)$/.exec(req.url ?? "")?.[1] : undefined;
      const handler: Handler | undefined = action ? (body) => agent.run(action, body) : routes[`${req.method} ${req.url}`];
      if (!handler) throw new BrowserError("no such route", 404);
      send(res, 200, { status: "ok", data: (await handler(req.method === "POST" ? await readJson(req) : {})) ?? null });
    } catch (error) {
      const status = error instanceof BrowserError ? error.status : 500;
      send(res, status, { status: "error", reason: error instanceof Error ? error.message.split("\n")[0] : "browser failed" });
    }
  });
}

/** The view's event stream: `state` (the tabs and the question for the person) on every change and `frame` on every repaint. */
function stream(host: BrowserHost, view: LiveView, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const emit = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  // A slow viewer skips to the newest picture instead of queueing all of them.
  let waiting: Frame | undefined;
  const frame = (next: Frame) => {
    if (res.writableNeedDrain) waiting = next;
    else emit("frame", next);
  };
  res.on("drain", () => {
    const next = waiting;
    waiting = undefined;
    if (next) frame(next);
  });
  const state = () => void host.tabs().then((tabs) => emit("state", { tabs, question: host.question })).catch(() => { /* the next change reports again */ });
  const unwatch = view.watch(frame);
  const unsubscribe = host.onChange(state);
  res.on("close", () => {
    unwatch();
    unsubscribe();
  });
  state();
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new BrowserError("send application/json", 415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BrowserError("request too large", 413);
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch { /* reported below */ }
  throw new BrowserError("the body must be a JSON object");
}
