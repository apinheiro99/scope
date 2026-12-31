// src/liveness-store.ts — liveness_events + job_liveness store (Taiga SCOPE
// Story #9 / Task #37, ADR-0037). Split out of lib/posting-store.mjs's
// recordLivenessEvent, ported to TypeScript on top of DbDriver. Sole store
// for liveness reads and writes since Task #38 deleted lib/job-liveness-store.ts
// (its url-keyed read path had no production callers left once the schema
// cutover landed).
//
// Aligned to db/postgres/schema.sql's canonical job_liveness shape
// (posting_id-keyed, UNIQUE(posting_id), no `url` column) per the Product
// Owner's 2026-09-03 cutover decision: the new schema is canonical, the old
// url-keyed shape is legacy runtime state only. The real PostgreSQL's
// job_liveness table is reconciled to this shape in place by
// db/postgres/schema.sql's version-4 migration (rebuild + dedupe by
// posting_id, dropping rows with no posting_id — job_liveness is a
// disposable current-state cache, always recomputable) — see that file's
// header. src/lib/pipeline-db-path.ts's openDriver() now bootstraps schema
// exclusively through db/postgres/schema.sql's migrate(), so this store never
// runs against the old shape in production.
import type { DbDriver } from "./db/driver.ts";
import { setQueueState } from "./posting-queue-store.ts";

export type LivenessResult = "active" | "expired" | "uncertain";

export interface RecordLivenessEventOptions {
  postingId: number;
  result: LivenessResult;
  code?: string | null;
  reason?: string | null;
  /** Task #661: the EvidenceRecord (rung provenance) behind the result, kept on the event only. */
  evidence?: unknown;
}

export interface Liveness {
  postingId: number;
  result: LivenessResult;
  code: string | null;
  reason: string | null;
  checkedAt: string;
}

interface JobLivenessRow {
  posting_id: number;
  result: LivenessResult;
  code: string | null;
  reason: string | null;
  checked_at: string;
}

/**
 * Reads the latest liveness check result for a posting (job_liveness is
 * posting_id-keyed, current-state cache — see this file's header). The one
 * read call site is rank-active-pool.mjs.
 */
export async function getLiveness(db: DbDriver, postingId: number): Promise<Liveness | null> {
  const rows = await db.query<JobLivenessRow>("SELECT * FROM job_liveness WHERE posting_id = ?", [postingId]);
  const row = rows[0];
  if (!row) return null;
  return { postingId: row.posting_id, result: row.result, code: row.code, reason: row.reason, checkedAt: row.checked_at };
}

/** Human-facing label per the ranking spec (LIVE_CONFIRMED/DEAD_CONFIRMED/LIVENESS_UNKNOWN). */
export function livenessLabel(result: LivenessResult | null | undefined): "LIVE_CONFIRMED" | "DEAD_CONFIRMED" | "LIVENESS_UNKNOWN" {
  if (result === "active") return "LIVE_CONFIRMED";
  if (result === "expired") return "DEAD_CONFIRMED";
  return "LIVENESS_UNKNOWN";
}

/**
 * Records one liveness check: appends to liveness_events AND upserts the
 * job_liveness current-state row (keyed on posting_id) in the SAME
 * db.transaction(), so current is always a reconstructible projection of
 * the event log — never an independent write. This is the reference
 * atomic-two-table-write pattern this codebase's Task #37 explicitly calls
 * out as needing to survive the split unchanged.
 */
export async function recordLivenessEvent(db: DbDriver, opts: RecordLivenessEventOptions): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.exec(
      "INSERT INTO liveness_events (posting_id, result, code, reason, checked_at, evidence) VALUES (?, ?, ?, ?, ?, ?)",
      [opts.postingId, opts.result, opts.code ?? null, opts.reason ?? null, now, opts.evidence == null ? null : JSON.stringify(opts.evidence)],
    );

    await tx.exec(
      `INSERT INTO job_liveness (posting_id, result, code, reason, checked_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(posting_id) DO UPDATE SET result=excluded.result, code=excluded.code, reason=excluded.reason,
         checked_at=excluded.checked_at`,
      [opts.postingId, opts.result, opts.code ?? null, opts.reason ?? null, now],
    );
  });
}

/** The one way a posting leaves the lists: queue_state expired (reversible) plus the recorded reason. */
export async function expirePosting(db: DbDriver, postingId: number, why: { code: string; reason?: string | null; evidence?: unknown }): Promise<void> {
  await setQueueState(db, postingId, "expired");
  await recordLivenessEvent(db, { postingId, result: "expired", ...why });
}
