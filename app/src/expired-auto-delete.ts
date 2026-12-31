// persistence-role: data-operation — one bounded data change owned by this module and invoked by workflow code; no I/O
// src/expired-auto-delete.ts — the one purge (PO 2026-12-27, no junk postings): age-expires old postings, then deletes
//   at once: expiry with 100% certainty, unverifiable postings onboarding is not working on, and (when mismatch_action
//            is delete) postings whose page shows another job;
//   after the grace: every other expired posting.
// Protected postings are never deleted; every delete leaves a tombstone (deletePostingGuarded), so none comes back.
import type { DbDriver } from "./db/driver.ts";
import { RUNTIME_SETTING_SEEDS } from "./db/runtime-setting-seeds.ts";
import { expirePosting } from "./liveness-store.ts";
import { listStalePostingIds, readStaleMaxAgeDays } from "./liveness/stale-age.ts";
import { expiredCertainty } from "./expired-certainty.ts";
import { applyOutcomePolicy, deletePostingGuarded, protectedReason, type Tombstone } from "./retrieval-outcome-policy.ts";
import { readRetryPolicy } from "./retrieval-retry-config.ts";
import { listByStatus } from "./retrieval-retry-store.ts";

const GRACE_KEY = "expired_auto_delete_grace_days";

/** Days an expired posting is kept before deletion (Config). A missing or invalid value is repaired with the default. */
export async function readGraceDays(db: DbDriver, now: Date = new Date()): Promise<number> {
  const [row] = await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [GRACE_KEY]);
  const configured = row ? Number(row.value) : NaN;
  if (Number.isFinite(configured) && configured >= 0) return configured;
  await db.exec(
    "INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    [GRACE_KEY, RUNTIME_SETTING_SEEDS[GRACE_KEY], now.toISOString()],
  );
  return Number(RUNTIME_SETTING_SEEDS[GRACE_KEY]);
}

export interface AutoDeleteCandidate { postingId: number; tombstone: Tombstone; due: boolean }

interface CandidateRow {
  id: number; state: string; hold: string | null; code: string | null; reached: string | Date;
  status: string | null; reason: string | null; failure: string | null; http: number | null; attempts: number | null;
}

/** Expired and unverifiable postings nothing protects; an expiry is dated from the first event of its current streak. */
export async function listAutoDeleteCandidates(db: DbDriver, now: Date, graceDays: number): Promise<AutoDeleteCandidate[]> {
  const rows = await db.query<CandidateRow>(
    `SELECT p.id AS id, p.queue_state AS state, p.onboarding_hold AS hold, l.code AS code,
            r.status AS status, r.reason AS reason, r.failure_class AS failure, r.http_status AS http, r.attempt_count AS attempts,
            COALESCE((SELECT MIN(e.checked_at) FROM liveness_events e WHERE e.posting_id = p.id AND e.result = 'expired'
                        AND e.checked_at > COALESCE((SELECT MAX(x.checked_at) FROM liveness_events x WHERE x.posting_id = p.id AND x.result <> 'expired'), '1970-01-01')),
                     p.updated_at) AS reached
       FROM postings p LEFT JOIN job_liveness l ON l.posting_id = p.id LEFT JOIN retrieval_retries r ON r.posting_id = p.id
      WHERE p.queue_state = 'expired' OR (r.status = 'unverifiable' AND p.onboarding_hold IS NULL)
      ORDER BY p.id`);
  const candidates: AutoDeleteCandidate[] = [];
  for (const r of rows) {
    const postingId = Number(r.id);
    if (await protectedReason(db, postingId)) continue;
    const reachedAt = new Date(r.reached).toISOString();
    if (r.status === "unverifiable" && r.hold === null) {
      candidates.push({ postingId, tombstone: { basis: "unverifiable", certainty: 0, reason: r.reason, reachedAt }, due: true });
      continue;
    }
    const certain = r.status === "expired"
      && expiredCertainty({ httpStatus: r.http, reason: r.reason, failureClass: r.failure, attemptCount: Number(r.attempts) }).certainty === 100;
    const graceOver = new Date(r.reached).getTime() + graceDays * 86_400_000 <= now.getTime();
    candidates.push({ postingId, tombstone: { basis: "expired", certainty: 100, reason: r.code ?? "expired", reachedAt }, due: certain || graceOver });
  }
  return candidates;
}

export interface AutoDeleteReport {
  dryRun: boolean;
  agedOut: number;
  graceDays: number;
  candidates: number;
  inGrace: number;
  wouldDelete: number;
  deleted: number;
  refused: { postingId: number; reason: string }[];
}

/** Report or execute one pass. Executes unless `forceDryRun` is set (the read-only report endpoint). */
export async function runAutoDelete(db: DbDriver, opts: { now?: Date; forceDryRun?: boolean } = {}): Promise<AutoDeleteReport> {
  const now = opts.now ?? new Date();
  const graceDays = await readGraceDays(db);
  const dryRun = opts.forceDryRun === true;
  const aged = await listStalePostingIds(db, await readStaleMaxAgeDays(db), now);
  if (!dryRun) {
    for (const id of aged) await expirePosting(db, id, { code: "stale_age", reason: "older than the posting age limit" });
  }
  const report: AutoDeleteReport = { dryRun, agedOut: aged.length, graceDays, candidates: 0, inGrace: 0, wouldDelete: 0, deleted: 0, refused: [] };

  const policy = await readRetryPolicy(db);
  const wrongJob = new Set<number>();
  for (const record of await listByStatus(db, "mismatch")) {
    const out = await applyOutcomePolicy(db, record, policy, { dryRun });
    if (out.action === "deleted") report.deleted++;
    else if (out.action === "would_delete") report.wouldDelete++;
    else continue;
    wrongJob.add(record.postingId);
  }

  const rest = (await listAutoDeleteCandidates(db, now, graceDays)).filter((c) => !wrongJob.has(c.postingId));
  const due = rest.filter((c) => c.due);
  report.candidates = rest.length + wrongJob.size;
  report.inGrace = rest.length - due.length;
  if (dryRun) {
    report.wouldDelete += due.length;
    return report;
  }
  for (const c of due) {
    const out = await deletePostingGuarded(db, c.postingId, { tombstone: c.tombstone, now });
    if (out.deleted) report.deleted++;
    else report.refused.push({ postingId: c.postingId, reason: out.refused ?? "refused" });
  }
  return report;
}

/** True when this identity was deleted before (so a re-listing can be recognised, not silently re-added). */
export async function isTombstoned(db: DbDriver, key: { provider?: string | null; sourceJobId?: string | null; canonicalUrl?: string | null }): Promise<boolean> {
  if (key.canonicalUrl) {
    if ((await db.query("SELECT 1 FROM posting_tombstones WHERE canonical_url = ? LIMIT 1", [key.canonicalUrl])).length > 0) return true;
  }
  if (key.provider && key.sourceJobId) {
    return (await db.query("SELECT 1 FROM posting_tombstones WHERE provider = ? AND source_job_id = ? LIMIT 1", [key.provider, key.sourceJobId])).length > 0;
  }
  return false;
}
