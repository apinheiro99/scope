// src/posting-duplicate-store.ts — read-only queries behind the duplicate planner (Taiga SCOPE Stories #271, #335).
// Nothing here writes. The queries take any object with a `query` method, so the planner can be handed a connection
// opened read-only (SQL stays in the persistence layer). What hangs off each posting lives in posting-consolidation-store.ts.

export interface ReadQuery {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface PostingRow { id: number; created_at: string; queue_state: string; title: string | null; company: string | null; location: string | null; has_description: number }
export interface SourceRowLite { id: number; posting_id: number; provider: string; canonical_url: string | null }

/** One row per posting: its first facts row (title, company, location) and whether it carries a description. */
export function loadPostings(q: ReadQuery): Promise<PostingRow[]> {
  return q.query<PostingRow>(
    `SELECT p.id, p.created_at, p.queue_state,
            f.title AS title, f.company_name AS company, f.location AS location,
            CASE WHEN COALESCE(LENGTH(f.description), 0) > 200 THEN 1 ELSE 0 END AS has_description
       FROM postings p
       LEFT JOIN posting_facts f ON f.id = (SELECT MIN(id) FROM posting_facts WHERE posting_id = p.id)`,
  );
}

export function loadSources(q: ReadQuery): Promise<SourceRowLite[]> {
  return q.query<SourceRowLite>("SELECT id, posting_id, provider, canonical_url FROM posting_sources");
}
