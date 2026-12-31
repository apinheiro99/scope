// Server-side reader of the canonical postings API (Taiga Story #188, Issue #185).
// Replaces the retired data/pipeline.md parser: the inbox now comes from the
// Observability API's GET /postings, paginated, and always carries an explicit
// state so the UI can tell "no postings" from "API unreachable" from "error".
import type { InboxJob } from "@/lib/scope";

export type InboxState =
  | { state: "ok" }
  | { state: "no_data"; reason: string }
  | { state: "error"; reason: string }
  | { state: "unreachable"; reason: string };

export type InboxResult = { inbox: InboxJob[]; status: InboxState };

const TIMEOUT_MS = 8000;

export function apiBase(): string {
  return process.env.OBSERVABILITY_API_INTERNAL_URL || "http://127.0.0.1:4310";
}

/** Cheap lifecycle probe: the dashboard only needs to know whether any canonical inbox posting exists before deciding first-run. */
export async function hasInboxPostings(states = "pending,processed"): Promise<boolean> {
  try {
    const res = await fetch(`${apiBase()}/postings?state=${states}&sort=recent&limit=1&offset=0`, {
      cache: "no-store",
      signal: AbortSignal.timeout(2500),
    });
    const body: { status?: string; data?: { total?: number } } = await res.json();
    return !!(res.ok && body.status === "ok" && Number(body.data?.total ?? 0) > 0);
  } catch {
    return false;
  }
}

/** Pending + processed postings (expired are not inbox rows), newest first, with their current fit. */
export async function loadInbox(): Promise<InboxResult> {
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/postings/inbox`, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    return { inbox: [], status: { state: "unreachable", reason: err instanceof Error ? err.message : "network error" } };
  }
  const body: { status?: string; reason?: string; data?: { items: InboxJob[] } } | null = await res.json().catch(() => null);
  if (!res.ok || !body) return { inbox: [], status: { state: "error", reason: `HTTP ${res.status}` } };
  if (body.status !== "ok" || !body.data) return { inbox: [], status: { state: "error", reason: body.reason || "unrecognized response" } };
  const inbox = body.data.items;
  return { inbox, status: inbox.length ? { state: "ok" } : { state: "no_data", reason: "no pending or processed postings" } };
}
