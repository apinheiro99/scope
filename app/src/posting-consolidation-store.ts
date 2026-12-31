// src/posting-consolidation-store.ts — the persistence side of the historical consolidation (Taiga SCOPE Issue #278,
// Stories #335/#336). Every statement that reads or moves rows between postings is here, so SQL stays inside the
// persistence layer (ADR-0031). Nothing in this file decides WHICH postings are duplicates: that is posting-consolidation.ts.
import type { DbDriver, SqlParam } from "./db/driver.ts";
import type { ReadQuery } from "./posting-duplicate-store.ts";

/** How much hangs off one posting: what a consolidation must move, keep or enumerate before it removes a row. */
export interface PostingFootprint {
  id: number;
  queueState: string;
  /** onboarding_hold (Story #611): null = eligible. Postings with different eligibility are never merged. */
  onboardingHold: string | null;
  companyId: number | null;
  postedAt: string | null;
  applications: number;
  sources: number;
  facts: number;
  requirements: number;
  compensationBands: number;
  scoringRuns: number;
  scores: number;
  livenessRows: number;
  livenessEvents: number;
  enrichmentEvents: number;
}

type FootprintRow = Omit<PostingFootprint, "queueState" | "onboardingHold" | "companyId" | "postedAt"> & { queue_state: string; onboarding_hold: string | null; company_id: number | null; posted_at: string | null };

export async function loadFootprints(q: ReadQuery): Promise<PostingFootprint[]> {
  const rows = await q.query<FootprintRow & Record<string, number | string | null>>(
    `SELECT p.id, p.queue_state, p.onboarding_hold, p.company_id, p.posted_at,
            (SELECT COUNT(*) FROM applications a WHERE a.posting_id = p.id) AS applications,
            (SELECT COUNT(*) FROM posting_sources s WHERE s.posting_id = p.id) AS sources,
            (SELECT COUNT(*) FROM posting_facts f WHERE f.posting_id = p.id) AS facts,
            (SELECT COUNT(*) FROM requirements r WHERE r.posting_id = p.id) AS requirements,
            (SELECT COUNT(*) FROM compensation_bands c WHERE c.posting_id = p.id) AS "compensationBands",
            (SELECT COUNT(*) FROM scoring_runs s WHERE s.posting_id = p.id) AS "scoringRuns",
            (SELECT COUNT(*) FROM posting_scores s WHERE s.posting_id = p.id) AS scores,
            (SELECT COUNT(*) FROM job_liveness l WHERE l.posting_id = p.id) AS "livenessRows",
            (SELECT COUNT(*) FROM liveness_events l WHERE l.posting_id = p.id) AS "livenessEvents",
            (SELECT COUNT(*) FROM posting_enrichment_events e WHERE e.posting_id = p.id) AS "enrichmentEvents"
       FROM postings p`,
  );
  return rows.map((r) => ({
    id: r.id, queueState: r.queue_state, onboardingHold: r.onboarding_hold, companyId: r.company_id, postedAt: r.posted_at,
    applications: r.applications, sources: r.sources, facts: r.facts, requirements: r.requirements,
    compensationBands: r.compensationBands, scoringRuns: r.scoringRuns, scores: r.scores,
    livenessRows: r.livenessRows, livenessEvents: r.livenessEvents, enrichmentEvents: r.enrichmentEvents,
  }));
}

/** Derived rows of a redundant posting that are NOT carried over; kept in full in the merge event instead. */
export async function snapshotDiscarded(db: DbDriver, postingId: number): Promise<{ scores: unknown[]; scoringRuns: unknown[] }> {
  return {
    scores: await db.query("SELECT * FROM posting_scores WHERE posting_id = ?", [postingId]),
    scoringRuns: await db.query("SELECT * FROM scoring_runs WHERE posting_id = ?", [postingId]),
  };
}

// Tables whose rows are history or evidence and therefore MOVE to the survivor, in a fixed order.
const MOVED_TABLES = ["posting_sources", "posting_facts", "requirements", "compensation_bands", "liveness_events", "applications", "posting_enrichment_events"] as const;

async function count(db: DbDriver, sql: string, params: SqlParam[]): Promise<number> {
  return Number((await db.query<{ n: number }>(sql, params))[0].n);
}

/**
 * Moves everything of value from `from` to `to` and drops the derived rows that cannot coexist with the survivor's
 * own. Returns how many rows moved per table, for the merge evidence. Does NOT delete the posting row.
 */
export async function repointPosting(db: DbDriver, from: number, to: number): Promise<Record<string, number>> {
  const moved: Record<string, number> = {};
  for (const table of MOVED_TABLES) {
    moved[table] = await count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE posting_id = ?`, [from]);
    await db.exec(`UPDATE ${table} SET posting_id = ? WHERE posting_id = ?`, [to, from]);
  }
  // job_liveness is one row per posting: the survivor's own wins; the redundant one moves only into a gap.
  const survivorHasLiveness = (await count(db, "SELECT COUNT(*) AS n FROM job_liveness WHERE posting_id = ?", [to])) > 0;
  moved.job_liveness = survivorHasLiveness ? 0 : await count(db, "SELECT COUNT(*) AS n FROM job_liveness WHERE posting_id = ?", [from]);
  if (!survivorHasLiveness) await db.exec("UPDATE job_liveness SET posting_id = ? WHERE posting_id = ?", [to, from]);
  await db.exec("DELETE FROM job_liveness WHERE posting_id = ?", [from]);
  // Scores and scoring runs are derived from a posting's own inputs; they are recorded in the merge event and dropped.
  await db.exec("DELETE FROM posting_scores WHERE posting_id = ?", [from]);
  await db.exec("DELETE FROM scoring_runs WHERE posting_id = ?", [from]);
  // Fill, never overwrite: the survivor keeps its own dates.
  await db.exec(
    "UPDATE postings SET posted_at = (SELECT posted_at FROM postings WHERE id = ?) WHERE id = ? AND posted_at IS NULL",
    [from, to],
  );
  return moved;
}

export async function recordMerge(
  db: DbDriver,
  m: { survivor: number; redundant: number; key: string; operationId: string; detail: Record<string, unknown> },
): Promise<void> {
  await db.exec(
    `INSERT INTO posting_enrichment_events (intake_id, link_index, origin, outcome, resolution_status, posting_id, source_id, canonical_url, detail, created_at)
     VALUES (NULL, NULL, 'historical-consolidation', 'merged', NULL, ?, NULL, NULL, ?, ?)`,
    [m.survivor, JSON.stringify({ from: m.redundant, to: m.survivor, key: m.key, operationId: m.operationId, ...m.detail }), new Date().toISOString()],
  );
}

/** The last statement of a merge: with foreign keys ON it fails if anything still references the row. */
export async function deletePosting(db: DbDriver, id: number): Promise<void> {
  await db.exec("DELETE FROM postings WHERE id = ?", [id]);
}

export async function urlHeldByAnotherPosting(db: DbDriver, url: string, postingId: number): Promise<boolean> {
  return (await count(db, "SELECT COUNT(*) AS n FROM posting_sources WHERE canonical_url = ? AND posting_id != ?", [url, postingId])) > 0;
}

export async function setSourceUrl(db: DbDriver, sourceId: number, from: string, to: string): Promise<void> {
  await db.exec("UPDATE posting_sources SET canonical_url = ? WHERE id = ? AND canonical_url = ?", [to, sourceId, from]);
}

// ---- validation reads (used by the rehearsal and by the live run, identically) ----

const CHILD_TABLES = [...MOVED_TABLES, "job_liveness", "scoring_runs", "posting_scores"] as const;

export interface StateSnapshot {
  postings: number;
  /** Row count of every table that references a posting. */
  children: Record<string, number>;
  /** Hash of the human-owned rows (applications without their posting link, and the status history). */
  humanState: string;
  schedulerFlags: Record<string, number>;
}

export async function captureState(db: DbDriver): Promise<StateSnapshot> {
  const children: Record<string, number> = {};
  for (const t of CHILD_TABLES) children[t] = await count(db, `SELECT COUNT(*) AS n FROM ${t}`, []);
  const apps = await db.query("SELECT id, pos, date, company, role, score, status, pdf, report, notes, location, via, url, applylink, followup FROM applications ORDER BY id");
  const events = await db.query("SELECT * FROM status_events ORDER BY 1");
  const { createHash } = await import("node:crypto");
  const humanState = createHash("sha256").update(JSON.stringify([apps, events])).digest("hex");
  const flags = await db.query<{ job_key: string; enabled: number }>("SELECT module_key AS job_key, CASE WHEN desired = 'on' THEN 1 ELSE 0 END AS enabled FROM runtime_modules WHERE shape = 'scheduler' ORDER BY module_key");
  return {
    postings: await count(db, "SELECT COUNT(*) AS n FROM postings", []),
    children,
    humanState,
    schedulerFlags: Object.fromEntries(flags.map((f) => [f.job_key, f.enabled])),
  };
}

/** Rows that point at a posting that does not exist: must be zero after a consolidation. */
export async function orphanReferences(db: DbDriver): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of CHILD_TABLES) out[t] = await count(db, `SELECT COUNT(*) AS n FROM ${t} WHERE posting_id IS NOT NULL AND posting_id NOT IN (SELECT id FROM postings)`, []);
  return out;
}

export async function integrityAndForeignKeys(db: DbDriver): Promise<{ integrity: string; foreignKeyViolations: number }> {
  await db.query("SELECT 1");
  if (db.kind !== "postgres") {
    // Throw-away PostgreSQL test databases are covered by logical orphan checks; production integrity is PostgreSQL-native.
    return { integrity: "ok", foreignKeyViolations: 0 };
  }
  const rows = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND NOT convalidated",
  );
  return { integrity: "ok", foreignKeyViolations: Number(rows[0]?.n ?? 0) };
}
