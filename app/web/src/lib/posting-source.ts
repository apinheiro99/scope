// Server-side reader of one posting from the canonical postings API (GET /postings/:id).
// Same envelope handling as inbox-source.ts: "not found" is told apart from "API unreachable".
import { apiBase } from "@/lib/inbox-source";

export type PostingDetail = {
  id: number;
  url: string | null;
  company: string;
  title: string;
  location: string | null;
  provider: string;
  postedAt: string;
  state: "pending" | "processed" | "expired";
  identityConflicts: { postingId: number; provider: string }[];
  facts: { modality: string | null; employmentType: string | null; description: string | null };
  /** Why the description is present or missing; `urlKind: "tracking"` = link never resolved, destination may vary. */
  enrichment: { state: "described" | "not_attempted" | "blocked" | "failed" | "no_description"; urlKind: "direct" | "tracking"; resolutionStatus: string | null };
  /** Applications linked through applications.posting_id; empty when no link exists. */
  applications: { n: number; status: string }[];
};

export type PostingResult = { state: "ok"; posting: PostingDetail } | { state: "not_found" } | { state: "unavailable"; reason: string };

export async function loadPosting(id: number): Promise<PostingResult> {
  try {
    const res = await fetch(`${apiBase()}/postings/${id}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    const body: { status?: string; reason?: string; data?: PostingDetail } = await res.json();
    if (res.status === 404) return { state: "not_found" };
    if (!res.ok || body.status !== "ok" || !body.data) return { state: "unavailable", reason: body.reason || `HTTP ${res.status}` };
    return { state: "ok", posting: body.data };
  } catch (err) {
    return { state: "unavailable", reason: err instanceof Error ? err.message : "network error" };
  }
}

export type PostingMatch = {
  resume: string;
  percent: number | null;
  explanation: {
    fits: Record<"requirements" | "role" | "seniority" | "location", number | null>;
    matched: { name: string; importance: string }[];
    missing: { name: string; importance: string }[];
  };
};

/** The stored match with the active resume; null when there is none yet or it cannot be read. */
export async function loadPostingMatch(id: number): Promise<PostingMatch | null> {
  try {
    const res = await fetch(`${apiBase()}/ranking/${id}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    const body: { status?: string; data?: PostingMatch } = await res.json();
    return res.ok && body.status === "ok" && body.data ? body.data : null;
  } catch {
    return null;
  }
}
