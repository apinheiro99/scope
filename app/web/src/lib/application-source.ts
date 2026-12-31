// Server-side reader of the canonical applications API (Taiga SCOPE Task #839, Story #836, Issue #834).
// Replaces the data/applications.md parser: application facts come from GET /applications, backed by canonical PostgreSQL.
// The Markdown tracker is an export-only view and is never read here.
import type { Application } from "@/lib/scope";
import { apiBase } from "@/lib/inbox-source";

const TIMEOUT_MS = 8000;

type ApiItem = Application & { url?: string | null };

/** Every tracked application, newest write last (tracker order). Empty when the API is down or the table is empty. */
export async function loadApplications(): Promise<Application[]> {
  try {
    const res = await fetch(`${apiBase()}/applications`, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body: { status?: string; data?: { items: ApiItem[] } } = await res.json();
    if (!res.ok || body.status !== "ok" || !body.data) return [];
    return body.data.items.map(({ n, date, company, via, role, score, status, pdf, report, notes }) => ({ n, date, company, via, role, score, status, pdf, report, notes }));
  } catch {
    return [];
  }
}
