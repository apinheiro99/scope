// api-client.ts — Taiga Story #530 Task #525: the ONLY way the SCOPE MCP reaches SCOPE data.
// A thin client of the existing SCOPE API. It refuses, before any request is made, every route that route-exposure.ts does not expose.
import { isExposed } from "./route-exposure.ts";

export type WriteMethod = "POST" | "PATCH" | "DELETE";

/** The API's own envelope (CONTRACT.md "No-data vs. error semantics"), kept verbatim. */
export type ApiEnvelope = { status: string; data?: unknown; reason?: string };

export type ApiResult =
  | { reachable: true; httpStatus: number; envelope: ApiEnvelope | null }
  | { reachable: false; reason: string };

export type ScopeApiClientOptions = {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/** The slowest read (the expiry report) takes about 15 s on a loaded host. */
const DEFAULT_TIMEOUT_MS = 60_000;

export class RouteNotAllowedError extends Error {
  constructor(method: string, path: string) {
    super(`"${method} ${path}" is not exposed by the SCOPE MCP`);
    this.name = "RouteNotAllowedError";
  }
}

function parseEnvelope(body: unknown): ApiEnvelope | null {
  return body && typeof body === "object" && typeof (body as ApiEnvelope).status === "string" ? (body as ApiEnvelope) : null;
}

export class ScopeApiClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ScopeApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async get(path: string, query: Record<string, string | number | boolean | undefined> = {}): Promise<ApiResult> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return this.request("GET", path, { search: params.toString() });
  }

  async send(method: WriteMethod, path: string, body: Record<string, unknown>): Promise<ApiResult> {
    return this.request(method, path, { body });
  }

  /** Never throws for transport problems: an unreachable API is a result, not a crash. No client headers are forwarded. */
  private async request(method: string, path: string, opts: { search?: string; body?: Record<string, unknown> }): Promise<ApiResult> {
    if (!isExposed(method, path)) throw new RouteNotAllowedError(method, path);
    const url = new URL(this.baseUrl + path);
    url.search = opts.search ?? "";
    try {
      const res = await this.fetchImpl(url, {
        method,
        ...(opts.body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const envelope = await res.json().then(parseEnvelope, () => null);
      return { reachable: true, httpStatus: res.status, envelope };
    } catch (err) {
      return { reachable: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}
