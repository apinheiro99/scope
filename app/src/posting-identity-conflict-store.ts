// src/posting-identity-conflict-store.ts — persistent provider identity conflicts (Taiga SCOPE Story #382, Issues #349/#350).
// An identity conflict says: these two postings carry the SAME strong provider identity (for example the iCIMS job id in
// the URL) but their titles are materially incompatible, so the provider reused or collided a technical id. Both postings
// are real, distinct opportunities and stay; this table only records the relationship and why nothing was merged.
// It is NOT a duplicate marker: the consolidation never offers a recorded conflict as a merge.
// The pair is stored once, ordered (posting_low < posting_high), so reading it from either side gives the same row.
import type { DbDriver } from "./db/driver.ts";
import type { ReadQuery } from "./posting-duplicate-store.ts";

export interface ConflictEvidence {
  titles: Record<string, string | null>;
  urls?: Record<string, string | null>;
  [k: string]: unknown;
}

export interface RegisterConflict {
  a: number;
  b: number;
  provider: string;
  identityKey: string;
  reason: string;
  evidence: ConflictEvidence;
}

export interface ConflictRow {
  id: number;
  postingLow: number;
  postingHigh: number;
  provider: string;
  identityKey: string;
  reason: string;
  evidence: ConflictEvidence;
  detectedAt: string;
}

/** The other posting of a conflict, seen from `postingId`. */
export interface Counterpart {
  postingId: number;
  counterpartId: number;
  provider: string;
  identityKey: string;
  reason: string;
}

type RawRow = Omit<ConflictRow, "evidence" | "postingLow" | "postingHigh" | "identityKey" | "detectedAt"> & {
  posting_low: number; posting_high: number; identity_key: string; detected_at: string; evidence: string;
};

const toRow = (r: RawRow): ConflictRow => ({
  id: r.id, postingLow: r.posting_low, postingHigh: r.posting_high, provider: r.provider,
  identityKey: r.identity_key, reason: r.reason, evidence: JSON.parse(r.evidence) as ConflictEvidence, detectedAt: r.detected_at,
});

/**
 * Records the conflict between two postings. Idempotent: the same pair and identity key is stored once whatever the order
 * of `a` and `b`, and an existing row keeps its original evidence. Returns whether a row was created.
 */
export async function registerConflict(db: DbDriver, c: RegisterConflict): Promise<{ created: boolean }> {
  if (c.a === c.b) throw new Error("an identity conflict needs two different postings");
  const low = Math.min(c.a, c.b);
  const high = Math.max(c.a, c.b);
  const before = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM posting_identity_conflicts");
  await db.exec(
    `INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [low, high, c.provider, c.identityKey, c.reason, JSON.stringify(c.evidence), new Date().toISOString()],
  );
  const after = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM posting_identity_conflicts");
  return { created: Number(after[0].n) > Number(before[0].n) };
}

export async function listConflicts(q: ReadQuery): Promise<ConflictRow[]> {
  return (await q.query<RawRow>("SELECT * FROM posting_identity_conflicts ORDER BY posting_low, posting_high, identity_key")).map(toRow);
}

/** Every recorded conflict as two-sided counterparts: a pair appears once for each of its postings. */
export async function listCounterparts(q: ReadQuery, postingIds?: number[]): Promise<Counterpart[]> {
  const rows = await q.query<{ posting_id: number; counterpart_id: number; provider: string; identity_key: string; reason: string }>(
    `SELECT posting_low AS posting_id, posting_high AS counterpart_id, provider, identity_key, reason FROM posting_identity_conflicts
     UNION ALL
     SELECT posting_high, posting_low, provider, identity_key, reason FROM posting_identity_conflicts
     ORDER BY 1, 2`,
  );
  const wanted = postingIds ? new Set(postingIds) : null;
  return rows
    .filter((r) => !wanted || wanted.has(r.posting_id))
    .map((r) => ({ postingId: r.posting_id, counterpartId: r.counterpart_id, provider: r.provider, identityKey: r.identity_key, reason: r.reason }));
}

/** True when the two postings already have a recorded conflict under any identity key. */
export async function hasConflict(q: ReadQuery, a: number, b: number): Promise<boolean> {
  const low = Math.min(a, b);
  const high = Math.max(a, b);
  return (await q.query("SELECT 1 FROM posting_identity_conflicts WHERE posting_low = ? AND posting_high = ?", [low, high])).length > 0;
}

/**
 * Called by the consolidation before it removes `from` (merged into `to`): the conflicts that named `from` now name `to`,
 * a conflict between the two vanishes (they are the same posting now), and a pair that already exists is not doubled.
 */
export async function repointConflicts(db: DbDriver, from: number, to: number): Promise<number> {
  const rows = await db.query<RawRow>("SELECT * FROM posting_identity_conflicts WHERE posting_low = ? OR posting_high = ?", [from, from]);
  for (const r of rows) {
    const other = r.posting_low === from ? r.posting_high : r.posting_low;
    await db.exec("DELETE FROM posting_identity_conflicts WHERE id = ?", [r.id]);
    if (other === to) continue;
    await db.exec(
      `INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [Math.min(other, to), Math.max(other, to), r.provider, r.identity_key, r.reason, r.evidence, r.detected_at],
    );
  }
  return rows.length;
}

/** Conflict rows that name a posting that does not exist (must be zero). */
export async function orphanConflicts(q: ReadQuery): Promise<number> {
  const r = await q.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM posting_identity_conflicts
      WHERE posting_low NOT IN (SELECT id FROM postings) OR posting_high NOT IN (SELECT id FROM postings)`,
  );
  return Number(r[0].n);
}

/** False when the optional conflict table is absent (legacy/offline snapshots may predate it). */
export async function conflictTableExists(q: ReadQuery): Promise<boolean> {
  try {
    await q.query("SELECT 1 FROM posting_identity_conflicts LIMIT 1");
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/no such table|does not exist/i.test(message)) return false;
    throw err;
  }
}
