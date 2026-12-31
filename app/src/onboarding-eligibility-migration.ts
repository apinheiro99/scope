// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/onboarding-eligibility-migration.ts — the reversible eligibility move of existing postings (Taiga SCOPE Story #616,
// Tasks #650, #652, #656, Epic #608). The hold model (migration v33) is empty on a live database: this module is what puts
// the postings that never passed retrieval + the identity guard under the entry gate, and what takes them back.
//   - selects ONLY pending postings with no verified retrieval and no hold yet (verified postings are never touched);
//   - sets onboarding_hold = 'migration_unverified' and nothing else: identity, content, dedup and queue_state are untouched;
//   - returns the exact ids, so rollback is "release exactly those still holding that reason" (a posting released or
//     re-held by anything else in between is left alone);
//   - reports invariants before/after: totals, per-queue_state counts, source/dedup identity counts and the held+eligible
//     reconciliation. The live application of this move is a PO decision (handoff section 6, item 1).
import type { DbDriver } from "./db/driver.ts";

export const MIGRATION_HOLD_REASON = "migration_unverified";
/** PO decision 2026-10-14: already-verified postings are held too and serve as the control cohort of onboarding. */
export const CONTROL_HOLD_REASON = "migration_control";

export interface EligibilityInvariants {
  postings: number;
  byQueueState: Record<string, number>;
  sources: number;
  distinctUrls: number;
  identityConflicts: number;
  held: number;
  eligible: number;
  /** Order-independent checksum of identity+content columns that must never change. */
  identityChecksum: string;
}

export async function captureInvariants(db: DbDriver): Promise<EligibilityInvariants> {
  const one = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0]?.n ?? 0);
  const byQueueState: Record<string, number> = {};
  for (const r of await db.query<{ s: string; n: number }>("SELECT queue_state AS s, COUNT(*) AS n FROM postings GROUP BY queue_state")) byQueueState[r.s] = r.n;
  const checksum = (await db.query<{ c: string | null }>(
    `SELECT group_concat(x, '|') AS c FROM (
       SELECT p.id || ':' || COALESCE(p.title, '') || ':' || COALESCE(p.company_id, '') || ':' || COALESCE(p.posted_at, '') || ':' || p.queue_state AS x FROM postings p ORDER BY p.id)`))[0]?.c ?? "";
  const sourceSig = (await db.query<{ c: string | null }>(
    "SELECT group_concat(x, '|') AS c FROM (SELECT id || ':' || posting_id || ':' || COALESCE(provider, '') || ':' || COALESCE(canonical_url, '') AS x FROM posting_sources ORDER BY id)"))[0]?.c ?? "";
  return {
    postings: await one("SELECT COUNT(*) AS n FROM postings"),
    byQueueState,
    sources: await one("SELECT COUNT(*) AS n FROM posting_sources"),
    distinctUrls: await one("SELECT COUNT(DISTINCT canonical_url) AS n FROM posting_sources"),
    identityConflicts: await one("SELECT COUNT(*) AS n FROM posting_identity_conflicts"),
    held: await one("SELECT COUNT(*) AS n FROM postings WHERE onboarding_hold IS NOT NULL"),
    eligible: await one("SELECT COUNT(*) AS n FROM postings WHERE onboarding_hold IS NULL"),
    identityChecksum: hash(checksum + "#" + sourceSig),
  };
}

function hash(s: string): string {
  // FNV-1a 64-bit via two 32-bit lanes: deterministic, dependency-free, enough to detect any identity/content change.
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${s.length}`;
}

/** The ids the move would hold: pending, never verified by retrieval + guard, not already held. Read-only. */
export async function planEligibilityMove(db: DbDriver): Promise<number[]> {
  const rows = await db.query<{ id: number }>(
    `SELECT p.id FROM postings p
      WHERE p.queue_state = 'pending' AND p.onboarding_hold IS NULL
        AND NOT EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code = 'retrieval_verified')
      ORDER BY p.id`);
  return rows.map((r) => r.id);
}

/** The control cohort: pending, already verified (retrieval + guard), not held. They must come back verified through onboarding. */
export async function planControlMove(db: DbDriver): Promise<number[]> {
  const rows = await db.query<{ id: number }>(
    `SELECT p.id FROM postings p
      WHERE p.queue_state = 'pending' AND p.onboarding_hold IS NULL
        AND EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code = 'retrieval_verified')
      ORDER BY p.id`);
  return rows.map((r) => r.id);
}

export interface MoveResult { moved: number[]; before: EligibilityInvariants; after: EligibilityInvariants; ok: boolean; problems: string[] }

function compare(before: EligibilityInvariants, after: EligibilityInvariants, moved: number): string[] {
  const problems: string[] = [];
  if (before.postings !== after.postings) problems.push(`posting total changed ${before.postings} -> ${after.postings}`);
  if (JSON.stringify(before.byQueueState) !== JSON.stringify(after.byQueueState)) problems.push("queue_state counts changed");
  if (before.sources !== after.sources || before.distinctUrls !== after.distinctUrls) problems.push("source/dedup identity counts changed");
  if (before.identityConflicts !== after.identityConflicts) problems.push("identity conflicts changed");
  if (before.identityChecksum !== after.identityChecksum) problems.push("identity/content checksum changed");
  if (after.held - before.held !== moved) problems.push(`held grew by ${after.held - before.held}, expected ${moved}`);
  if (after.held + after.eligible !== before.held + before.eligible) problems.push("held + eligible no longer reconciles to the prior population");
  return problems;
}

/** Applies the move in ONE transaction and verifies the invariants; on any problem it rolls the transaction back. */
export async function applyEligibilityMove(db: DbDriver, ids: number[], reason: string = MIGRATION_HOLD_REASON): Promise<MoveResult> {
  const before = await captureInvariants(db);
  let result: MoveResult | null = null;
  try {
    await db.transaction(async (tx) => {
      let moved = 0;
      for (const id of ids) {
        const r = await tx.query<{ id: number }>(
          "UPDATE postings SET onboarding_hold = ? WHERE id = ? AND onboarding_hold IS NULL AND queue_state = 'pending' RETURNING id", [reason, id]);
        moved += r.length;
      }
      const after = await captureInvariants(tx);
      const problems = compare(before, after, moved);
      result = { moved: ids, before, after, ok: problems.length === 0, problems };
      if (problems.length > 0) throw new Error(`eligibility move invariants failed: ${problems.join("; ")}`);
    });
  } catch (e) {
    if (result) return result;
    throw e;
  }
  return result!;
}

/** Releases exactly the ids that still hold the migration reason; anything else (re-held, released, deleted) is left alone. */
export async function rollbackEligibilityMove(db: DbDriver, ids: number[], reason: string = MIGRATION_HOLD_REASON): Promise<{ released: number; skipped: number }> {
  let released = 0;
  await db.transaction(async (tx) => {
    for (const id of ids) {
      const r = await tx.query<{ id: number }>("UPDATE postings SET onboarding_hold = NULL WHERE id = ? AND onboarding_hold = ? RETURNING id", [id, reason]);
      released += r.length;
    }
  });
  return { released, skipped: ids.length - released };
}
