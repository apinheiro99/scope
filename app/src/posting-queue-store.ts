// src/posting-queue-store.ts — the pending/processed/expired queue of canonical postings (Taiga SCOPE Story #254 /
// Task #255, Epic #186). It replaces the retired pipeline_entries store: the lifecycle is
// `postings.queue_state`, the posting's own date is `postings.posted_at`, and a posting's identity (URL,
// company, title) comes from postings, posting_sources, companies and posting_facts. No rendered markdown,
// no position: the queue is ordered by posting id, i.e. by arrival.
import type { DbDriver } from "./db/driver.ts";
import { ELIGIBLE_SQL } from "./onboarding-eligibility-store.ts";

export const QUEUE_STATES = ["pending", "processed", "expired"] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

export interface QueuedPosting {
  postingId: number;
  /** Canonical URL of the posting's oldest source. */
  url: string | null;
  company: string;
  title: string;
  location: string | null;
  provider: string;
  firstSeenAt: string;
  /** `posted:` date of the posting, when its origin knew one. */
  postedAt: string | null;
  state: QueueState;
  /** Why the onboarding gate holds this posting (Story #611), null when it is eligible. */
  onboardingHold: string | null;
}

interface QueuedRow {
  posting_id: number; url: string | null; company: string; title: string; location: string | null;
  provider: string; first_seen_at: string; posted_at: string | null; state: QueueState; onboarding_hold: string | null;
}

// One row per posting; the oldest source wins so a posting is never duplicated (same rule as GET /postings).
const QUEUED_SQL = `
  SELECT p.id AS posting_id,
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
         p.onboarding_hold AS onboarding_hold
    FROM postings p
    JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
    LEFT JOIN companies c ON c.id = p.company_id`;

function toQueued(r: QueuedRow): QueuedPosting {
  return {
    postingId: r.posting_id, url: r.url, company: r.company, title: r.title, location: r.location,
    provider: r.provider, firstSeenAt: r.first_seen_at, postedAt: r.posted_at?.slice(0, 10) ?? null, state: r.state, onboardingHold: r.onboarding_hold,
  };
}

/**
 * Postings in arrival order; `state` narrows to one lifecycle state, omitted means every posting. `eligibleOnly` drops the
 * postings held by the onboarding gate (Story #611): every consumer that WORKS the queue (evaluation, archive, ranking) sets
 * it; dedup and inventory readers keep the default, because a held posting is still a known posting.
 */
export async function listQueued(db: DbDriver, state?: QueueState, opts: { eligibleOnly?: boolean } = {}): Promise<QueuedPosting[]> {
  const where: string[] = [];
  const params: string[] = [];
  if (state) { where.push("p.queue_state = ?"); params.push(state); }
  if (opts.eligibleOnly) where.push(ELIGIBLE_SQL);
  const rows = await db.query<QueuedRow>(`${QUEUED_SQL}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY p.id`, params);
  return rows.map(toQueued);
}

/** One posting as the queue sees it, or null when no posting has that id. */
export async function getQueuedPosting(db: DbDriver, postingId: number): Promise<QueuedPosting | null> {
  const rows = await db.query<QueuedRow>(`${QUEUED_SQL} WHERE p.id = ?`, [postingId]);
  return rows[0] ? toQueued(rows[0]) : null;
}

/** Count of postings per lifecycle state (every state is present, zero included). */
export async function countByState(db: DbDriver): Promise<Record<QueueState, number>> {
  const out = Object.fromEntries(QUEUE_STATES.map((s) => [s, 0])) as Record<QueueState, number>;
  for (const r of await db.query<{ state: QueueState; n: number }>("SELECT queue_state AS state, COUNT(*) AS n FROM postings GROUP BY queue_state")) out[r.state] = r.n;
  return out;
}

/** Moves one posting to a lifecycle state; false when no posting has that id. */
export async function setQueueState(db: DbDriver, postingId: number, state: QueueState): Promise<boolean> {
  const rows = await db.query<{ id: number }>(
    "UPDATE postings SET queue_state = ?, updated_at = ? WHERE id = ? RETURNING id",
    [state, new Date().toISOString(), postingId],
  );
  return rows.length > 0;
}

/** Moves the posting that owns `canonicalUrl` (any of its sources) to a lifecycle state; false when none does. */
export async function setQueueStateByUrl(db: DbDriver, canonicalUrl: string, state: QueueState): Promise<boolean> {
  const rows = await db.query<{ id: number }>(
    `UPDATE postings SET queue_state = ?, updated_at = ?
      WHERE id IN (SELECT posting_id FROM posting_sources WHERE canonical_url = ?) RETURNING id`,
    [state, new Date().toISOString(), canonicalUrl],
  );
  return rows.length > 0;
}

/** True when a posting source already carries `canonicalUrl` (the dedup guard of a dry run). */
export async function hasPostingUrl(db: DbDriver, canonicalUrl: string): Promise<boolean> {
  return (await db.query("SELECT 1 FROM posting_sources WHERE canonical_url = ? LIMIT 1", [canonicalUrl])).length > 0;
}
