// src/posting-store.ts — write/read API for postings, posting_sources,
// posting_snapshots, posting_facts, requirements, skill_mentions/aliases and
// compensation_bands (Taiga SCOPE Story #9 / Task #37, ADR-0037). Ported
// from lib/posting-store.mjs onto DbDriver, split so each store owns a
// clear set of tables (see company-store.ts, liveness-store.ts,
// scoring-store.ts for the other three).
//
// Conservative on identity per the original module's explicit instruction:
// canonical_url is the strongest available signal today (provider+
// source_job_id when a caller actually has it, title is never used as a
// dedup key). getOrCreatePostingSource only merges when the SAME
// canonical_url (or provider+source_job_id) is already known — it never
// guesses.
import type { DbDriver } from "./db/driver.ts";
import { getOrCreateCompany } from "./company-store.ts";

export interface GetOrCreatePostingSourceOptions {
  title?: string;
  companyName?: string;
  canonicalUrl?: string;
  provider?: string;
  sourceJobId?: string;
  idNamespace?: string;
}

export interface PostingSourceResult {
  postingId: number;
  sourceId: number;
  created: boolean;
}

interface SourceLookupRow {
  id: number;
  posting_id: number;
}

interface InsertIdRow {
  id: number;
}

/**
 * Core find-then-create logic, run directly against whatever DbDriver `db`
 * is handed — NEVER opens its own transaction. Two call shapes:
 *
 *  - Standalone callers use `getOrCreatePostingSource` below, which wraps
 *    this in its own db.transaction() (the pre-split behaviour: "posting
 *    insert" + "source insert" + "company find-or-create" land atomically).
 *  - A caller that needs the posting write to be part of a LARGER atomic
 *    unit — a caller that needs the posting write to commit or roll back
 *    together with other writes (Taiga SCOPE Story #9 / Task #37
 *    follow-up, Human Decision 1) — calls `getOrCreatePostingSourceTx`
 *    directly with the `tx` handle from ITS OWN db.transaction(). Calling
 *    `getOrCreatePostingSource` (the transaction-opening wrapper) from
 *    inside an already-open transaction throws ("cannot start a
 *    transaction within a transaction") since node:postgresql has one physical
 *    connection per DbDriver and BEGIN does not nest — this split exists
 *    specifically to avoid that trap.
 *
 * getOrCreateCompany itself never opens its own transaction (see
 * company-store.ts) — it just runs its statements against whatever handle
 * it is given, so nesting it here never adds a second BEGIN either.
 */
export async function getOrCreatePostingSourceTx(
  db: DbDriver,
  opts: GetOrCreatePostingSourceOptions,
): Promise<PostingSourceResult> {
  const canonicalUrl = opts.canonicalUrl || null;
  const provider = opts.provider || "unknown";
  const sourceJobId = opts.sourceJobId || null;
  const now = new Date().toISOString();

  let existingSource: SourceLookupRow | null = null;
  if (canonicalUrl) {
    const rows = await db.query<SourceLookupRow>(
      "SELECT id, posting_id FROM posting_sources WHERE canonical_url = ?",
      [canonicalUrl],
    );
    existingSource = rows[0] ?? null;
  }
  if (!existingSource && sourceJobId) {
    const rows = await db.query<SourceLookupRow>(
      "SELECT id, posting_id FROM posting_sources WHERE provider = ? AND source_job_id = ?",
      [provider, sourceJobId],
    );
    existingSource = rows[0] ?? null;
  }
  if (existingSource) {
    await db.exec("UPDATE posting_sources SET last_seen_at = ? WHERE id = ?", [now, existingSource.id]);
    return { postingId: existingSource.posting_id, sourceId: existingSource.id, created: false };
  }

  const companyId = opts.companyName ? await getOrCreateCompany(db, opts.companyName) : null;

  const postingRows = await db.query<InsertIdRow>(
    "INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id",
    [companyId, opts.title || "", now, now],
  );
  const postingId = postingRows[0].id;

  const sourceRows = await db.query<InsertIdRow>(
    `INSERT INTO posting_sources (posting_id, provider, source_job_id, id_namespace, canonical_url, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [postingId, provider, sourceJobId, opts.idNamespace || null, canonicalUrl, now, now],
  );

  return { postingId, sourceId: sourceRows[0].id, created: true };
}

/**
 * Standalone entry point: wraps getOrCreatePostingSourceTx in its own
 * db.transaction(). Do not call this from inside another db.transaction()
 * — use getOrCreatePostingSourceTx directly with that transaction's `tx`
 * handle instead (see that function's doc for why).
 */
export async function getOrCreatePostingSource(
  db: DbDriver,
  opts: GetOrCreatePostingSourceOptions,
): Promise<PostingSourceResult> {
  return db.transaction((tx) => getOrCreatePostingSourceTx(tx, opts));
}

export interface RecordSnapshotOptions {
  postingSourceId: number;
  contentType?: string;
  sourceMethod?: string;
  payload?: string | null;
  payloadHash?: string | null;
  captureStatus?: string;
}

/** Persists a raw payload verbatim. Never transform before calling this. */
export async function recordSnapshot(db: DbDriver, opts: RecordSnapshotOptions): Promise<number> {
  const now = new Date().toISOString();
  const rows = await db.query<InsertIdRow>(
    `INSERT INTO posting_snapshots (posting_source_id, content_type, source_method, payload, payload_hash, capture_status, captured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      opts.postingSourceId,
      opts.contentType || "text/plain",
      opts.sourceMethod || "unknown",
      opts.payload ?? null,
      opts.payloadHash ?? null,
      opts.captureStatus || "success",
      now,
    ],
  );
  return rows[0].id;
}

export interface InsertFactsOptions {
  postingId: number;
  snapshotId?: number | null;
  title?: string | null;
  companyName?: string | null;
  location?: string | null;
  modality?: string | null;
  employmentType?: string | null;
  seniority?: string | null;
  description?: string | null;
  education?: string | null;
  workAuthorization?: string | null;
  travel?: string | null;
  extraJson?: unknown;
  extractionMethod?: string;
  confidence?: number | null;
  modelVersion?: string | null;
}

/**
 * Inserts a derived-facts row. extractionMethod defaults to 'verbatim' —
 * callers copying a structured API field straight through should leave it;
 * anything parsed/inferred must pass a more honest method ('heuristic',
 * 'ai:{model}', ...).
 */
export async function insertFacts(db: DbDriver, opts: InsertFactsOptions): Promise<number> {
  const now = new Date().toISOString();
  const id = await appendFactRow(db, opts, now);
  // postings.title/updated_at track the latest known facts (identity stays
  // thin — this is just keeping the display title current).
  if (opts.title) {
    await db.exec("UPDATE postings SET title = ?, updated_at = ? WHERE id = ?", [opts.title, now, opts.postingId]);
  }
  return id;
}

/** Row-only append to posting_facts: no side effect on `postings`. Data operations that must leave identity state untouched use this. */
export async function appendFactRow(db: DbDriver, opts: InsertFactsOptions, now: string = new Date().toISOString()): Promise<number> {
  const rows = await db.query<InsertIdRow>(
    `INSERT INTO posting_facts (
       posting_id, snapshot_id, title, company_name, location, modality, employment_type,
       seniority, description, education, work_authorization, travel, extra_json,
       extraction_method, confidence, model_version, extracted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      opts.postingId,
      opts.snapshotId ?? null,
      opts.title ?? null,
      opts.companyName ?? null,
      opts.location ?? null,
      opts.modality ?? null,
      opts.employmentType ?? null,
      opts.seniority ?? null,
      opts.description ?? null,
      opts.education ?? null,
      opts.workAuthorization ?? null,
      opts.travel ?? null,
      opts.extraJson ? JSON.stringify(opts.extraJson) : null,
      opts.extractionMethod || "verbatim",
      opts.confidence ?? null,
      opts.modelVersion ?? null,
      now,
    ],
  );
  return rows[0].id;
}

export async function latestFacts(db: DbDriver, postingId: number): Promise<Record<string, unknown> | null> {
  const rows = await db.query(
    "SELECT * FROM posting_facts WHERE posting_id = ? ORDER BY id DESC LIMIT 1",
    [postingId],
  );
  return rows[0] ?? null;
}

export interface AddRequirementOptions {
  postingId: number;
  factId?: number | null;
  rawText: string;
  category?: string;
  kind?: string | null;
  yearsMin?: number | null;
  yearsMax?: number | null;
  extractionMethod?: string;
  confidence?: number | null;
}

/** Appends one requirement row, preserving raw_text always. */
export async function addRequirement(db: DbDriver, opts: AddRequirementOptions): Promise<number> {
  const now = new Date().toISOString();
  const rows = await db.query<InsertIdRow>(
    `INSERT INTO requirements (posting_id, fact_id, raw_text, category, kind, years_min, years_max, extraction_method, confidence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      opts.postingId,
      opts.factId ?? null,
      opts.rawText,
      opts.category || "unspecified",
      opts.kind ?? null,
      opts.yearsMin ?? null,
      opts.yearsMax ?? null,
      opts.extractionMethod || "heuristic",
      opts.confidence ?? null,
      now,
    ],
  );
  return rows[0].id;
}

// addSkillMention / resolveSkillByAlias were intentionally NOT ported here
// (Human Decision on Taiga SCOPE Story #9 / Task #37, resolved 2026-09-02):
// skill_mentions/skill_aliases/skills are dropped entirely from
// db/postgres/schema.sql's canonical baseline (ADR-0032 contradiction C1 —
// zero rows, zero writers in the legacy schema they were copied from), and
// a repo-wide grep confirmed no live caller invokes either function outside
// the old lib/posting-store.mjs and its own tests. Aligning to the new
// baseline means these two operations have no home to be ported to, not
// that they were dropped by oversight.

export interface AddCompensationBandOptions {
  postingId: number;
  factId?: number | null;
  minAmount?: number | null;
  maxAmount?: number | null;
  currency?: string | null;
  period?: string | null;
  zoneText?: string | null;
  rawText?: string | null;
}

/**
 * Same band for the same posting is stored once (Task #862): a rescan, a merge or a reprocess of an unchanged source value adds
 * nothing; a value the source has since changed is a new row (history). Amounts, currency and period are compared as stored.
 */
export async function addCompensationBandOnce(db: DbDriver, opts: AddCompensationBandOptions): Promise<{ id: number; created: boolean }> {
  const nullSafe = db.kind === "postgres" ? "IS NOT DISTINCT FROM" : "IS";
  const same = await db.query<InsertIdRow>(
    `SELECT id FROM compensation_bands WHERE posting_id = ? AND min_amount ${nullSafe} ? AND max_amount ${nullSafe} ? AND currency ${nullSafe} ? AND period ${nullSafe} ? ORDER BY id LIMIT 1`,
    [opts.postingId, opts.minAmount ?? null, opts.maxAmount ?? null, opts.currency ?? null, opts.period ?? null],
  );
  if (same[0]) return { id: same[0].id, created: false };
  return { id: await addCompensationBand(db, opts), created: true };
}

export async function addCompensationBand(db: DbDriver, opts: AddCompensationBandOptions): Promise<number> {
  const now = new Date().toISOString();
  const rows = await db.query<InsertIdRow>(
    `INSERT INTO compensation_bands (posting_id, fact_id, min_amount, max_amount, currency, period, zone_text, raw_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      opts.postingId,
      opts.factId ?? null,
      opts.minAmount ?? null,
      opts.maxAmount ?? null,
      opts.currency ?? null,
      opts.period ?? null,
      opts.zoneText ?? null,
      opts.rawText ?? null,
      now,
    ],
  );
  return rows[0].id;
}
