// src/posting-enrichment-store.ts — the persistence side of Posting Enrichment (Taiga SCOPE Story #194, Story #254).
// The identity decision lives in src/posting-enrichment.ts; every statement it needs against posting_sources,
// postings and posting_enrichment_events is here, so SQL stays inside the persistence layer (ADR-0031).
import type { DbDriver } from "./db/driver.ts";

export interface SourceRow { id: number; posting_id: number; provider: string; canonical_url: string | null }

export interface EnrichmentEventRow {
  intakeId: number | null;
  linkIndex: number | null;
  origin: string;
  outcome: string;
  resolutionStatus: string | null;
  postingId: number | null;
  sourceId: number | null;
  canonicalUrl: string;
  detail?: Record<string, unknown>;
}

export interface NewSourceRow {
  provider: string;
  sourceJobId: string | null;
  canonicalUrl: string;
  intakeId: number | null;
  linkIndex: number | null;
}

export async function recordEnrichmentEvent(db: DbDriver, e: EnrichmentEventRow): Promise<void> {
  await db.exec(
    `INSERT INTO posting_enrichment_events (intake_id, link_index, origin, outcome, resolution_status, posting_id, source_id, canonical_url, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [e.intakeId, e.linkIndex, e.origin, e.outcome, e.resolutionStatus, e.postingId, e.sourceId, e.canonicalUrl || null, e.detail ? JSON.stringify(e.detail) : null, new Date().toISOString()],
  );
}

export async function insertSource(db: DbDriver, postingId: number, s: NewSourceRow): Promise<number> {
  const now = new Date().toISOString();
  const rows = await db.query<{ id: number }>(
    `INSERT INTO posting_sources (posting_id, provider, source_job_id, canonical_url, intake_id, link_index, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [postingId, s.provider, s.sourceJobId, s.canonicalUrl, s.intakeId, s.linkIndex, now, now],
  );
  return rows[0].id;
}

export async function insertPosting(db: DbDriver, p: { companyId: number | null; title: string; postedAt: string | null }): Promise<number> {
  const now = new Date().toISOString();
  const rows = await db.query<{ id: number }>(
    "INSERT INTO postings (company_id, title, posted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    [p.companyId, p.title, p.postedAt, now, now],
  );
  return rows[0].id;
}

/** Sources recorded under this canonical URL, including the legacy `~~url~~` strike-through spelling (Issue #245). */
export function findSourcesByUrl(db: DbDriver, canonicalUrl: string): Promise<SourceRow[]> {
  return db.query<SourceRow>(
    "SELECT id, posting_id, provider, canonical_url FROM posting_sources WHERE canonical_url IN (?, ?, ?)",
    [canonicalUrl, `~~${canonicalUrl}`, `~~${canonicalUrl}~~`],
  );
}

/** Candidates for a job-identity match: stored URLs matching a LIKE pattern (the caller verifies the identity key). */
export function findSourcesByUrlLike(db: DbDriver, like: string): Promise<SourceRow[]> {
  return db.query<SourceRow>("SELECT id, posting_id, provider, canonical_url FROM posting_sources WHERE canonical_url ILIKE ?", [like]);
}

export async function findPostingTitle(db: DbDriver, postingId: number): Promise<string | null> {
  const rows = await db.query<{ title: string | null }>("SELECT title FROM postings WHERE id = ?", [postingId]);
  return rows[0]?.title ?? null;
}

export function findSourcesByProviderJobId(db: DbDriver, provider: string, sourceJobId: string): Promise<SourceRow[]> {
  return db.query<SourceRow>("SELECT id, posting_id, provider, canonical_url FROM posting_sources WHERE provider = ? AND source_job_id = ?", [provider, sourceJobId]);
}

export function findSourcesByQueueLink(db: DbDriver, intakeId: number, linkIndex: number, provider: string): Promise<SourceRow[]> {
  return db.query<SourceRow>("SELECT id, posting_id, provider, canonical_url FROM posting_sources WHERE intake_id = ? AND link_index = ? AND provider = ?", [intakeId, linkIndex, provider]);
}

/** True when the source was once recorded as a blocked link (HTTP 401/403/429, login wall, captcha). */
export async function sourceWasBlocked(db: DbDriver, sourceId: number): Promise<boolean> {
  return (await db.query<{ id: number }>("SELECT id FROM posting_enrichment_events WHERE source_id = ? AND outcome = 'blocked' LIMIT 1", [sourceId])).length > 0;
}

/** Marks a source as seen again (a rerun is a no-op beyond this timestamp). */
export async function touchSource(db: DbDriver, sourceId: number): Promise<void> {
  await db.exec("UPDATE posting_sources SET last_seen_at = ? WHERE id = ?", [new Date().toISOString(), sourceId]);
}

/** Points a blocked-stub source at the URL its retry resolved to. */
export async function retargetSource(db: DbDriver, sourceId: number, canonicalUrl: string): Promise<void> {
  await db.exec("UPDATE posting_sources SET canonical_url = ?, last_seen_at = ? WHERE id = ?", [canonicalUrl, new Date().toISOString(), sourceId]);
}
