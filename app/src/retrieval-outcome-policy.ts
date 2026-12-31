// src/retrieval-outcome-policy.ts — turns settled retrieval outcomes into the approved lifecycle actions.
// Taiga SCOPE Story #495 / Task #498, Atlas ADR-0062 decision 7 (policies), ADR-0059 (outcome taxonomy).
//
// expired_action  (delete | keep, default delete): acts only on PROVEN expiry (listing_or_expired with a provider-proven reason).
// mismatch_action (keep | delete, default keep):   acts only on a mismatch the guard produced from a structured page.
// Unverifiable, pending, exhausted, 429, blocked, unavailable: never touched here. Nothing is an age rule.
// A delete is one transaction, refused when anything protected references the posting, and rolled back when it would leave
// a new foreign-key violation. The values come from the policy (runtime_settings); no value here is operational.
import type { DbDriver } from "./db/driver.ts";
import type { RetryPolicy } from "./retrieval-retry-config.ts";
import { type RetryRecord, listByStatus } from "./retrieval-retry-store.ts";
import { expirePosting } from "./liveness-store.ts";
// @ts-expect-error -- parse.mjs is a legacy module without type declarations
import { normalizeTextKey } from "./tracker/parse.mjs";

/** What the provider itself said proves the job is gone (ADR-0059): everything else in listing_or_expired is not proof. */
// expired_redirect / expired_text: the provider said so; http_410: Gone; http_404_confirmed: not found on consecutive, spaced attempts.
export const PROVEN_EXPIRY_REASONS: readonly string[] = ["expired_redirect", "expired_text", "expired_text_explicit", "expired_valid_through", "http_410", "http_404_confirmed"];
/** Guard reasons that come from a structured job page showing another job (ADR-0059): the only mismatch evidence strong enough to act on. */
export const STRONG_MISMATCH_REASONS: readonly string[] = ["other_job_id", "title_contradicts", "company_contradicts"];

export type PolicyAction = "deleted" | "would_delete" | "kept" | "refused" | "untouched";

export interface PolicyResult {
  postingId: number;
  status: RetryRecord["status"];
  action: PolicyAction;
  reason: string;
  /** Rows removed (or that would be removed) per table, for deletes. */
  removed?: Record<string, number>;
}

export function isProvenExpiry(r: Pick<RetryRecord, "status" | "failureClass" | "reason">): boolean {
  return r.status === "expired" && (r.failureClass === "listing_or_expired" || r.failureClass === "unavailable") && r.reason !== null && PROVEN_EXPIRY_REASONS.includes(r.reason);
}

export function isStrongMismatch(r: Pick<RetryRecord, "status" | "failureClass" | "reason" | "evidence">): boolean {
  const e = r.evidence as { structured?: boolean; reasons?: string[] } | null;
  return r.status === "mismatch" && r.failureClass === "mismatch" && r.reason !== null && STRONG_MISMATCH_REASONS.includes(r.reason)
    && e !== null && e.structured === true && (e.reasons ?? []).some((x) => STRONG_MISMATCH_REASONS.includes(x));
}

// Child rows removed with a posting, in dependency order. posting_enrichment_events is an audit trail (no foreign key) and stays;
// a retrieval_retries record goes with the posting through ON DELETE CASCADE.
const DELETE_ORDER: { table: string; where: string }[] = [
  // requirements/compensation may reference posting_facts.fact_id, so they must go before facts.
  { table: "requirements", where: "posting_id = ?" },
  { table: "compensation_bands", where: "posting_id = ?" },
  { table: "posting_facts", where: "posting_id = ?" },
  { table: "scoring_runs", where: "posting_id = ?" },
  { table: "posting_scores", where: "posting_id = ?" },
  { table: "liveness_events", where: "posting_id = ?" },
  { table: "job_liveness", where: "posting_id = ?" },
  { table: "posting_snapshots", where: "posting_source_id IN (SELECT id FROM posting_sources WHERE posting_id = ?)" },
  { table: "posting_sources", where: "posting_id = ?" },
];

async function n(db: DbDriver, sql: string, params: (string | number)[]): Promise<number> {
  return Number((await db.query<{ n: number }>(sql, params))[0].n);
}

/** A job's name without its annotations: "(Remote)" and the "~~ — note" a title may carry. */
const jobKey = (text: string | null): string => normalizeTextKey((text ?? "").replace(/~~.*|\(.*?\)/g, ""));

/** An application with no link (imported or typed by hand) still names its company and role. */
async function hasApplicationFor(db: DbDriver, job: { company: string | null; title: string }): Promise<boolean> {
  const applications = await db.query<{ company: string; role: string }>("SELECT company, role FROM applications");
  return applications.some((a) => jobKey(a.company) === jobKey(job.company) && jobKey(a.role) === jobKey(job.title));
}

/** Why a posting must not be deleted, or null. Applications (with their notes and status history) and identity conflicts are protected. */
export async function protectedReason(db: DbDriver, postingId: number): Promise<string | null> {
  if ((await n(db, "SELECT COUNT(*) AS n FROM applications WHERE posting_id = ?", [postingId])) > 0) return "protected_application";
  // An application may name the job only by its link (imported or typed by hand).
  if ((await n(db, "SELECT COUNT(*) AS n FROM posting_sources s JOIN applications a ON s.canonical_url IN (a.url, a.applylink) WHERE s.posting_id = ?", [postingId])) > 0) return "protected_application";
  const [job] = await db.query<{ company: string | null; title: string }>("SELECT c.name AS company, p.title FROM postings p LEFT JOIN companies c ON c.id = p.company_id WHERE p.id = ?", [postingId]);
  if (job && (await hasApplicationFor(db, job))) return "protected_application";
  if ((await n(db, "SELECT COUNT(*) AS n FROM posting_identity_conflicts WHERE posting_low = ? OR posting_high = ?", [postingId, postingId])) > 0) return "protected_identity_conflict";
  return null;
}

export interface DeleteOutcome {
  deleted: boolean;
  wouldDelete: boolean;
  refused: string | null;
  removed: Record<string, number>;
}

/** Why the posting is going, kept in its tombstone. Omitted: the owner deleted it by hand. */
export interface Tombstone {
  basis: string;
  certainty: number;
  reason?: string | null;
  reachedAt?: string;
}

/** One tombstone per source, so no URL or job id of a deleted posting can create it again. */
async function writeTombstones(db: DbDriver, postingId: number, t: Tombstone, now: string): Promise<void> {
  await db.exec(
    `INSERT INTO posting_tombstones (posting_id, provider, source_job_id, id_namespace, canonical_url, company, title, certainty, basis, reason, reached_at, deleted_at)
     SELECT p.id, s.provider, s.source_job_id, s.id_namespace, s.canonical_url, co.name, p.title, ?, ?, ?, ?, ?
       FROM postings p LEFT JOIN posting_sources s ON s.posting_id = p.id LEFT JOIN companies co ON co.id = p.company_id
      WHERE p.id = ?`,
    [t.certainty, t.basis, t.reason ?? null, t.reachedAt ?? now, now, postingId]);
}

/**
 * Deletes one posting and its dependent rows in ONE transaction, only when nothing protected references it and the
 * database has no new foreign-key violation afterwards, and remembers it in a tombstone. `dryRun` writes nothing.
 */
export async function deletePostingGuarded(db: DbDriver, postingId: number, opts: { dryRun?: boolean; tombstone?: Tombstone; now?: Date } = {}): Promise<DeleteOutcome> {
  const exists = (await n(db, "SELECT COUNT(*) AS n FROM postings WHERE id = ?", [postingId])) > 0;
  if (!exists) return { deleted: false, wouldDelete: false, refused: "posting_not_found", removed: {} };
  const refused = await protectedReason(db, postingId);
  if (refused) return { deleted: false, wouldDelete: false, refused, removed: {} };

  const removed: Record<string, number> = {};
  for (const { table, where } of DELETE_ORDER) removed[table] = await n(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, [postingId]);
  removed.postings = 1;
  if (opts.dryRun) return { deleted: false, wouldDelete: true, refused: null, removed };

  try {
    await db.transaction(async (tx) => {
      await writeTombstones(tx, postingId, opts.tombstone ?? { basis: "manual", certainty: 100 }, (opts.now ?? new Date()).toISOString());
      for (const { table, where } of DELETE_ORDER) await tx.exec(`DELETE FROM ${table} WHERE ${where}`, [postingId]);
      await tx.exec("DELETE FROM postings WHERE id = ?", [postingId]);
      // Both supported test and runtime databases enforce foreign keys; any violation aborts this transaction.
    });
  } catch (e) {
    return { deleted: false, wouldDelete: false, refused: `delete_failed:${(e as Error).message}`, removed: {} };
  }
  return { deleted: true, wouldDelete: false, refused: null, removed };
}

/** Keeps a proven-expired posting identifiable: queue_state and job_liveness both say expired. */
async function markExpired(db: DbDriver, record: RetryRecord): Promise<void> {
  await expirePosting(db, record.postingId, { code: "retrieval_expired", reason: record.reason, evidence: (record.evidence as { ladder?: unknown } | null)?.ladder ?? null });
}

export interface PolicyOptions {
  dryRun?: boolean;
}

/** Applies the configured action to one settled record. Never throws for a refused delete: the posting is kept and reported. */
export async function applyOutcomePolicy(db: DbDriver, record: RetryRecord, policy: Pick<RetryPolicy, "mismatchAction">, opts: PolicyOptions = {}): Promise<PolicyResult> {
  const base = { postingId: record.postingId, status: record.status };

  if (record.status === "expired") {
    if (!isProvenExpiry(record)) return { ...base, action: "untouched", reason: "expiry_not_proven" };
    // Hard deletion has one owner: expired-auto-delete.ts. Settlement only records the terminal lifecycle state;
    // the governed cleanup later applies certainty, grace, tombstone and protected-reference checks.
    if (!opts.dryRun) await markExpired(db, record);
    return { ...base, action: "kept", reason: "governed_auto_delete" };
  }

  if (record.status === "mismatch") {
    if (!isStrongMismatch(record)) return { ...base, action: "untouched", reason: "mismatch_evidence_not_strong" };
    if (policy.mismatchAction === "delete") {
      const out = await deletePostingGuarded(db, record.postingId, { dryRun: opts.dryRun, tombstone: { basis: "mismatch", certainty: 100, reason: record.reason } });
      if (out.deleted) return { ...base, action: "deleted", reason: record.reason ?? "mismatch", removed: out.removed };
      if (out.wouldDelete) return { ...base, action: "would_delete", reason: record.reason ?? "mismatch", removed: out.removed };
      return { ...base, action: "refused", reason: out.refused ?? "refused" };
    }
    return { ...base, action: "kept", reason: "mismatch_action_keep" };
  }

  // pending and unverifiable: settlement never deletes; the scheduled purge (expired-auto-delete.ts) owns unverifiable.
  return { ...base, action: "untouched", reason: "never_auto_deleted" };
}

export interface SweepResult {
  dryRun: boolean;
  results: PolicyResult[];
  deleted: number;
  wouldDelete: number;
  kept: number;
  refused: number;
}

/** Applies the policies to every record already in an expired or mismatch state (e.g. after Config changed an action). */
export async function sweepOutcomePolicies(db: DbDriver, policy: Pick<RetryPolicy, "mismatchAction">, opts: PolicyOptions = {}): Promise<SweepResult> {
  const results: PolicyResult[] = [];
  for (const status of ["expired", "mismatch"] as const) {
    for (const record of await listByStatus(db, status)) results.push(await applyOutcomePolicy(db, record, policy, opts));
  }
  const count = (a: PolicyAction) => results.filter((r) => r.action === a).length;
  return { dryRun: Boolean(opts.dryRun), results, deleted: count("deleted"), wouldDelete: count("would_delete"), kept: count("kept"), refused: count("refused") };
}
