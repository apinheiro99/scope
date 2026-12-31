// persistence-role: data-operation — one bounded, evidence-gated data change (carry-forward of proven title/location); no I/O
// src/posting-facts-backfill.ts — Task #874 / Issue #873. Before Issue #871, a verified retrieval could append a LATEST posting_facts row
// with NULL/empty title and/or location while an earlier fact of the same posting still held a proven value. Readers take the latest
// row, so the value was hidden. This module appends ONE new latest row per affected posting that carries the missing field(s) forward
// from the most recent earlier non-empty fact, with explicit extra_json.carriedForward provenance. Append-only; nothing is inferred;
// postings/posting_sources/applications are never touched (appendFactRow has no side effect on postings).
import type { DbDriver } from "./db/driver.ts";
import { appendFactRow } from "./posting-store.ts";

type Field = "title" | "location";
const FIELDS: Field[] = ["title", "location"];

interface LatestRow {
  id: number; posting_id: number; snapshot_id: number | null; title: string | null; company_name: string | null; location: string | null;
  modality: string | null; employment_type: string | null; seniority: string | null; description: string | null; education: string | null;
  work_authorization: string | null; travel: string | null; extra_json: string | null; extraction_method: string;
  confidence: number | null; model_version: string | null;
}

export interface FactCandidate { postingId: number; latestFactId: number; sources: Partial<Record<Field, number>>; values: Partial<Record<Field, string>> }
export interface BackfillCounts { totalPostings: number; totalFacts: number; candidates: number; titleGaps: number; locationGaps: number }
export interface BackfillResult extends BackfillCounts { inserted: number; samples: Array<{ postingId: number; newFactId: number; title: string | null; location: string | null; carriedForward: unknown }> }

type Q = Pick<DbDriver, "query">;

const missing = (v: string | null | undefined): boolean => v === null || v === undefined || v.trim() === "";

/** The CURRENT latest fact of every posting that lacks title and/or location, with the most recent earlier non-empty value of each missing field. */
export async function findCandidates(q: Q): Promise<FactCandidate[]> {
  const out: FactCandidate[] = [];
  const latest = await q.query<{ posting_id: number; id: number; title: string | null; location: string | null }>(
    `SELECT f.posting_id, f.id, f.title, f.location FROM posting_facts f
      WHERE f.id = (SELECT MAX(id) FROM posting_facts WHERE posting_id = f.posting_id)
        AND (f.title IS NULL OR TRIM(f.title) = '' OR f.location IS NULL OR TRIM(f.location) = '')
      ORDER BY f.posting_id`,
  );
  for (const row of latest) {
    const cand: FactCandidate = { postingId: row.posting_id, latestFactId: row.id, sources: {}, values: {} };
    for (const field of FIELDS) {
      if (!missing(row[field])) continue;
      const prior = await q.query<{ id: number; v: string }>(
        `SELECT id, ${field} AS v FROM posting_facts WHERE posting_id = ? AND id < ? AND ${field} IS NOT NULL AND TRIM(${field}) <> '' ORDER BY id DESC LIMIT 1`,
        [row.posting_id, row.id],
      );
      if (prior[0]) { cand.sources[field] = prior[0].id; cand.values[field] = prior[0].v; }
    }
    if (Object.keys(cand.sources).length) out.push(cand);
  }
  return out;
}

export async function countGaps(q: Q): Promise<BackfillCounts> {
  const candidates = await findCandidates(q);
  const n = async (sql: string) => Number((await q.query<{ n: number }>(sql))[0].n);
  return {
    totalPostings: await n("SELECT COUNT(*) AS n FROM postings"),
    totalFacts: await n("SELECT COUNT(*) AS n FROM posting_facts"),
    candidates: candidates.length,
    titleGaps: candidates.filter((c) => c.sources.title !== undefined).length,
    locationGaps: candidates.filter((c) => c.sources.location !== undefined).length,
  };
}

function carriedProvenance(c: FactCandidate): Record<string, unknown> {
  const fields = FIELDS.filter((f) => c.sources[f] !== undefined);
  const ids = fields.map((f) => c.sources[f]!);
  const single = new Set(ids).size === 1;
  // One historical row for every filled field keeps the #871 shape; different rows must not claim a false singular source.
  return single ? { fields, fromFactId: ids[0] } : { fields, fromFactIds: Object.fromEntries(fields.map((f) => [f, c.sources[f]])) };
}

/** Appends the carry-forward rows in ONE transaction, re-evaluating the latest rows inside it. A second call finds nothing. */
export async function applyBackfill(db: DbDriver): Promise<BackfillResult> {
  const samples: BackfillResult["samples"] = [];
  const inserted = await db.transaction(async (tx) => {
    const candidates = await findCandidates(tx);
    for (const c of candidates) {
      const row = (await tx.query<LatestRow>("SELECT * FROM posting_facts WHERE id = ?", [c.latestFactId]))[0];
      let extra: Record<string, unknown> = {};
      if (row.extra_json !== null && row.extra_json !== undefined) {
        let parsed: unknown;
        try { parsed = JSON.parse(row.extra_json); } catch { throw new Error(`posting_facts ${row.id} (posting ${c.postingId}) has malformed extra_json; refusing to discard provenance`); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`posting_facts ${row.id} (posting ${c.postingId}) has non-object extra_json; refusing to discard provenance`);
        extra = parsed as Record<string, unknown>;
      }
      const carriedForward = carriedProvenance(c);
      const newId = await appendFactRow(tx, {
        postingId: row.posting_id, snapshotId: row.snapshot_id,
        title: c.values.title ?? row.title, location: c.values.location ?? row.location,
        companyName: row.company_name, modality: row.modality, employmentType: row.employment_type, seniority: row.seniority,
        description: row.description, education: row.education, workAuthorization: row.work_authorization, travel: row.travel,
        extraJson: { ...extra, carriedForward }, extractionMethod: row.extraction_method, confidence: row.confidence, modelVersion: row.model_version,
      });
      if (samples.length < 5 || Object.keys(c.sources).length > 1 && new Set(Object.values(c.sources)).size > 1 && samples.length < 8) {
        samples.push({ postingId: c.postingId, newFactId: newId, title: c.values.title ?? row.title, location: c.values.location ?? row.location, carriedForward });
      }
    }
    return candidates.length;
  });
  return { ...(await countGaps(db)), inserted, samples };
}
