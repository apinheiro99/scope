// lib/read/postings.ts — read model of the canonical postings (Taiga Story #188,
// Issue #185). Reads postings + posting_sources + companies + posting_facts; the
// queue state and the posting's own date are columns of postings (Story #254).
// Read-only: never a write, never a file.
import type { DbDriver } from "../../db/driver.ts";
import { htmlToStructuredText, looksLikeHtml } from "../../description-text.ts";
import { DESCRIPTION_MIN_CHARS } from "../../posting-identity-guard.ts";

export const POSTING_STATES = ["pending", "processed", "expired"] as const;
export type PostingState = (typeof POSTING_STATES)[number];
export const POSTING_SORTS = ["recent", "company", "title"] as const;
export type PostingSort = (typeof POSTING_SORTS)[number];

export const MAX_LIMIT = 1000;
export const DEFAULT_LIMIT = 50;

export type PostingItem = {
  id: number;
  url: string | null;
  company: string;
  title: string;
  location: string | null;
  provider: string;
  firstSeenAt: string;
  /** The posting's own date (`postings.posted_at`), else the first-seen date. */
  postedAt: string;
  state: PostingState;
  /**
   * Postings that share this posting's strong provider identity but are a different opportunity (Story #382). Recorded,
   * persistent state: both postings are kept on purpose. Empty for nearly every posting. The human identifier of the
   * counterpart is the same `id` this item carries, rendered `#<id>`.
   */
  identityConflicts: { postingId: number; provider: string }[];
};

/**
 * Why a posting has, or lacks, a description (Taiga Issues #391/#392). Derived from the latest enrichment event of
 * the posting; nothing is guessed. `urlKind` tells whether the stored link is a tracking/gate link whose destination
 * was never resolved by SCOPE (Story #270) and may differ between opens.
 */
export type EnrichmentState = "described" | "not_attempted" | "blocked" | "failed" | "no_description";
export type PostingEnrichment = { state: EnrichmentState; urlKind: "direct" | "tracking"; resolutionStatus: string | null };

export function enrichmentOf(hasDescription: boolean, latest: { outcome: string; resolutionStatus: string | null } | undefined, everBlocked = false): PostingEnrichment {
  const rs = latest?.resolutionStatus ?? null;
  const urlKind = rs === "skipped:tracking_link" ? "tracking" : "direct";
  let state: EnrichmentState = "no_description";
  if (hasDescription) state = "described";
  else if (urlKind === "tracking") state = "not_attempted";
  else if (everBlocked || /^http_(401|403|429)\b|loginwall|captcha/.test(rs ?? "")) state = "blocked";
  else if (rs?.startsWith("unresolved")) state = "failed";
  return { state, urlKind, resolutionStatus: rs };
}

export type PostingsQuery = {
  states?: PostingState[];
  /** Include postings held by the retrieval queue. Default false: they are not Inbox material. */
  includeHeld?: boolean;
  q?: string;
  company?: string;
  provider?: string;
  sort?: PostingSort;
  limit?: number;
  offset?: number;
};

export type PostingsPage = { items: PostingItem[]; total: number; limit: number; offset: number };

export type PostingsSummary = {
  total: number;
  byState: Record<PostingState, number>;
  byProvider: { provider: string; count: number }[];
  lastSeenAt: string | null;
};

// One row per posting. A posting has exactly one source today (5,117 = 5,117);
// if that ever changes, the oldest source wins so a posting is never duplicated.
const BASE = `
  SELECT p.id AS id,
         ps.canonical_url AS url,
         COALESCE(NULLIF(c.name, ''),
                  (SELECT f.company_name FROM posting_facts f
                    WHERE f.posting_id = p.id AND f.company_name <> ''
                    ORDER BY f.extracted_at DESC, f.id DESC LIMIT 1), '') AS company,
         p.title AS title,
         (SELECT f.location FROM posting_facts f
           WHERE f.posting_id = p.id AND f.location <> ''
           ORDER BY f.extracted_at DESC, f.id DESC LIMIT 1) AS location,
         ps.provider AS provider,
         ps.first_seen_at AS first_seen_at,
         p.posted_at AS posted_at,
         p.queue_state AS state,
         -- The Inbox lists verified postings only (Story #451, ADR-0063): one that has not passed the retrieval ladder and
         -- the identity guard (no retrieval_verified event), or whose retrieval is not resolved (waiting for a retry,
         -- unverifiable, mismatch, kept expired), is held in the Rate Limit views instead. This is the only place that rule lives.
         (EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)
          OR NOT EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code = 'retrieval_verified')
          -- Story #611: a posting held by the onboarding gate (provider/board not onboarded) is held here too.
          OR p.onboarding_hold IS NOT NULL) AS held
    FROM postings p
    JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
    LEFT JOIN companies c ON c.id = p.company_id`;

type Row = {
  id: number;
  url: string | null;
  company: string;
  title: string;
  location: string | null;
  provider: string;
  first_seen_at: string;
  posted_at: string | null;
  state: PostingState;
  held: number;
};

function toItem(r: Row, conflicts: { postingId: number; provider: string }[] = []): PostingItem {
  return {
    id: r.id,
    url: r.url,
    company: r.company,
    title: r.title,
    location: r.location,
    provider: r.provider,
    firstSeenAt: r.first_seen_at,
    postedAt: r.posted_at?.slice(0, 10) ?? r.first_seen_at.slice(0, 10),
    state: r.state,
    identityConflicts: conflicts,
  };
}


function where(q: PostingsQuery): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (q.states && q.states.length) {
    clauses.push(`state IN (${q.states.map(() => "?").join(",")})`);
    params.push(...q.states);
  }
  if (!q.includeHeld) clauses.push("held = FALSE");
  if (q.q) {
    clauses.push(`(POSITION(LOWER(?) IN LOWER(title)) > 0 OR POSITION(LOWER(?) IN LOWER(company)) > 0)`);
    params.push(q.q, q.q);
  }
  if (q.company) {
    clauses.push(`LOWER(company) = LOWER(?)`);
    params.push(q.company);
  }
  if (q.provider) {
    clauses.push(`provider = ?`);
    params.push(q.provider);
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

const ORDER: Record<PostingSort, string> = {
  recent: "first_seen_at DESC, id DESC",
  company: "LOWER(company) ASC, LOWER(title) ASC, id ASC",
  title: "LOWER(title) ASC, LOWER(company) ASC, id ASC",
};

export type PostingDetail = PostingItem & {
  /** Latest derived facts; null where the source never provided the value. */
  facts: { modality: string | null; employmentType: string | null; description: string | null };
  /** Applications that point at this posting via `applications.posting_id` (Story: posting detail page). Empty until a link exists; never inferred. */
  applications: { n: number; status: string }[];
  /** Why the description is present or missing, and whether the stored link is an unresolved tracking link. */
  enrichment: PostingEnrichment;
};
async function conflictsOfAsync(db: DbDriver, ids: number[]): Promise<Map<number, { postingId: number; provider: string }[]>> {
  const out = new Map<number, { postingId: number; provider: string }[]>();
  if (ids.length === 0) return out;
  const marks = ids.map(() => "?").join(",");
  const rows = await db.query<{ id: number; other: number; provider: string }>(
    `SELECT posting_low AS id, posting_high AS other, provider FROM posting_identity_conflicts WHERE posting_low IN (${marks})
     UNION ALL
     SELECT posting_high, posting_low, provider FROM posting_identity_conflicts WHERE posting_high IN (${marks})
     ORDER BY 1, 2`, [...ids, ...ids]);
  for (const r of rows) (out.get(r.id) ?? out.set(r.id, []).get(r.id)!).push({ postingId: r.other, provider: r.provider });
  return out;
}

export async function listPostingsAsync(db: DbDriver, q: PostingsQuery = {}): Promise<PostingsPage> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const w = where(q);
  const total = Number((await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM (${BASE}) b${w.sql}`, w.params))[0]?.n ?? 0);
  const rows = await db.query<Row>(`SELECT * FROM (${BASE}) b${w.sql} ORDER BY ${ORDER[q.sort ?? "recent"]} LIMIT ? OFFSET ?`, [...w.params, limit, offset]);
  const conflicts = await conflictsOfAsync(db, rows.map((r) => r.id));
  return { items: rows.map((r) => toItem(r, conflicts.get(r.id))), total, limit, offset };
}

/** Every Inbox posting in one query, newest first: for readers that filter and page over the whole set. */
export async function listAllPostingsAsync(db: DbDriver, states: PostingState[]): Promise<PostingItem[]> {
  const w = where({ states });
  const rows = await db.query<Row>(`SELECT * FROM (${BASE}) b${w.sql} ORDER BY ${ORDER.recent}`, w.params);
  const conflicts = await conflictsOfAsync(db, rows.map((r) => r.id));
  return rows.map((r) => toItem(r, conflicts.get(r.id)));
}

export async function getPostingsSummaryAsync(db: DbDriver): Promise<PostingsSummary> {
  const byState = Object.fromEntries(POSTING_STATES.map((x) => [x, 0])) as Record<PostingState, number>;
  let total = 0;
  for (const r of await db.query<{ state: PostingState; n: number }>(`SELECT state, COUNT(*) AS n FROM (${BASE}) b WHERE held = FALSE GROUP BY state`)) {
    byState[r.state] = Number(r.n); total += Number(r.n);
  }
  const byProvider = await db.query<{ provider: string; count: number }>(`SELECT provider, COUNT(*) AS count FROM (${BASE}) b WHERE held = FALSE GROUP BY provider ORDER BY count DESC, provider`);
  const lastSeenAt = (await db.query<{ last: string | null }>("SELECT MAX(first_seen_at) AS last FROM posting_sources"))[0]?.last ?? null;
  return { total, byState, byProvider: byProvider.map((x) => ({ provider: x.provider, count: Number(x.count) })), lastSeenAt };
}

export async function getPostingAsync(db: DbDriver, id: number): Promise<PostingDetail | null> {
  const row = (await db.query<Row>(`SELECT * FROM (${BASE}) b WHERE id = ?`, [id]))[0];
  if (!row) return null;
  const [facts, applications, latestRows, blockedRows, conflicts] = await Promise.all([
    db.query<{ modality: string | null; employmentType: string | null; description: string | null }>(
      `SELECT modality, employment_type AS "employmentType", description FROM posting_facts WHERE posting_id = ? ORDER BY extracted_at DESC, id DESC LIMIT 1`, [id]),
    db.query<{ n: number; status: string }>("SELECT id AS n, status FROM applications WHERE posting_id = ? ORDER BY id", [id]),
    db.query<{ outcome: string; resolutionStatus: string | null }>(`SELECT outcome, resolution_status AS "resolutionStatus" FROM posting_enrichment_events WHERE posting_id = ? ORDER BY id DESC LIMIT 1`, [id]),
    db.query("SELECT 1 FROM posting_enrichment_events WHERE posting_id = ? AND outcome = 'blocked' LIMIT 1", [id]),
    conflictsOfAsync(db, [id]),
  ]);
  const fact = facts[0]; const latest = latestRows[0];
  return {
    ...toItem(row, conflicts.get(id)),
    facts: { modality: fact?.modality || null, employmentType: fact?.employmentType || null, description: fact?.description ? (looksLikeHtml(fact.description) ? htmlToStructuredText(fact.description) : fact.description) : null },
    enrichment: enrichmentOf(Boolean(fact?.description && fact.description.trim().length >= DESCRIPTION_MIN_CHARS), latest, blockedRows.length > 0),
    applications,
  };
}

export async function postingsTableIsEmptyAsync(db: DbDriver): Promise<boolean> {
  return Number((await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM postings"))[0]?.n ?? 0) === 0;
}
