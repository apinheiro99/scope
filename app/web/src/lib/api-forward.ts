// api-forward.ts — the web route handlers that change or compute data hand the request to the SCOPE API, the one
// implementation shared with the MCP, and answer in the shape the pages read.
import { apiBase } from "./inbox-source";

const TIMEOUT_MS = 35_000;

type Envelope = { status?: string; data?: Record<string, unknown>; reason?: string };

export async function callApi(method: string, path: string, body?: unknown): Promise<{ status: number; envelope: Envelope; retryAfter: string | null }> {
  try {
    const res = await fetch(`${apiBase()}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: res.status, envelope: (await res.json()) as Envelope, retryAfter: res.headers.get("Retry-After") };
  } catch {
    return { status: 503, envelope: { status: "error", reason: "the SCOPE API is not reachable" }, retryAfter: "5" };
  }
}

/** Success answers `{ ok: true, ...data }`; a refusal answers `{ error }` with the API's status. */
export async function forwardToApi(method: string, path: string, body?: unknown): Promise<Response> {
  const { status, envelope, retryAfter } = await callApi(method, path, body);
  if (envelope.status === "ok") return Response.json({ ok: true, ...envelope.data });
  return Response.json({ error: envelope.reason ?? "request failed" }, { status, ...(retryAfter ? { headers: { "Retry-After": retryAfter } } : {}) });
}

/** The request body as an object, or null when it is not one. */
export async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const badJson = (): Response => Response.json({ error: "bad json" }, { status: 400 });
