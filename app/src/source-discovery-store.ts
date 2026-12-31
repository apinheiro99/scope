// src/source-discovery-store.ts — persistence for ATS Source Discovery (Taiga SCOPE Story #196 / Task #227,
// Epic #186, ADR-0043 arrows A7/A8). Holds every SQL statement of the stage: the read-only Canonical
// Postings signal reader, the source registry lifecycle (proposed -> enabled), the explicit promotion
// rule and the stage's own persisted run state (`discovery_runs`, migration v24).
//
// The registry lifecycle lives in `sources.registry_status`: proposed (found, not scannable) | enabled
// (ATS Source Scan reads it) | unsupported (no provider can scan it) | disabled (switched off by an
// operator). Nothing in this module enables a source except `promoteSource`, and that requires a live
// confirmation recorded in `confirmed_at` — a found URL is never confirmation.
import type { DbDriver } from "./db/driver.ts";

export type RegistryStatus = "proposed" | "enabled" | "unsupported" | "disabled";
export type RunStatus = "running" | "success" | "partial" | "failed";

export interface PostingSignal {
  companyId: number;
  canonicalUrl: string;
  /** Lowest posting_sources.id that carried this URL — the evidence pointer. */
  sampleSourceId: number;
}

export interface SourceRow {
  id: number;
  companyId: number;
  companyName: string;
  provider: string;
  endpoint: string | null;
  registryStatus: RegistryStatus;
  scanStatus: string;
  discoveryMethod: string;
  discoverySignal: string | null;
  discoveryEvidence: string | null;
  confirmedAt: string | null;
  confirmationEvidence: string | null;
  promotedAt: string | null;
  promotedBy: string | null;
  firstSeenAt: string;
}

const SOURCE_SELECT = `
  SELECT s.id, s.company_id AS "companyId", c.name AS "companyName", s.provider, s.endpoint,
         s.registry_status AS "registryStatus", s.scan_status AS "scanStatus", s.discovery_method AS "discoveryMethod",
         s.discovery_signal AS "discoverySignal", s.discovery_evidence AS "discoveryEvidence",
         s.confirmed_at AS "confirmedAt", s.confirmation_evidence AS "confirmationEvidence",
         s.promoted_at AS "promotedAt", s.promoted_by AS "promotedBy", s.first_seen_at AS "firstSeenAt"
  FROM sources s JOIN companies c ON c.id = s.company_id`;

/** Read-only: every distinct (company, URL) the Canonical Postings carry. Never writes. */
export async function readPostingSignals(db: DbDriver): Promise<PostingSignal[]> {
  return db.query<PostingSignal>(
    `SELECT p.company_id AS "companyId", ps.canonical_url AS "canonicalUrl", MIN(ps.id) AS "sampleSourceId"
     FROM posting_sources ps JOIN postings p ON p.id = ps.posting_id
     WHERE ps.canonical_url IS NOT NULL AND p.company_id IS NOT NULL
     GROUP BY p.company_id, ps.canonical_url
     ORDER BY p.company_id, ps.canonical_url`,
  );
}

export interface ProposeInput {
  companyId: number;
  provider: string;
  boardIdentifier: string | null;
  endpoint: string | null;
  careersUrl: string | null;
  signal: string;
  evidence: string | null;
  /** Set only by a live probe (board exists AND lists >= 1 job); never by URL detection. */
  confirmationEvidence?: string | null;
}

/**
 * Records one discovered source. Idempotent on (company, provider, board): an existing row only moves
 * `last_seen_at` (and gains a confirmation if it had none), its status and provenance are never
 * overwritten. A provider 'unknown' row is born `unsupported`; every other row is born `proposed`.
 */
export async function proposeSource(db: DbDriver, input: ProposeInput, now: string): Promise<{ id: number; created: boolean }> {
  const boardEq = db.kind === "postgres" ? "IS NOT DISTINCT FROM" : "IS";
  const existing = await db.query<{ id: number; confirmedAt: string | null }>(
    `SELECT id, confirmed_at AS "confirmedAt" FROM sources WHERE company_id = ? AND provider = ? AND board_identifier ${boardEq} ?`,
    [input.companyId, input.provider, input.boardIdentifier],
  );
  if (existing.length > 0) {
    const row = existing[0];
    await db.exec("UPDATE sources SET last_seen_at = ? WHERE id = ?", [now, row.id]);
    if (input.confirmationEvidence && !row.confirmedAt) {
      await db.exec("UPDATE sources SET confirmed_at = ?, confirmation_evidence = ? WHERE id = ?", [now, input.confirmationEvidence, row.id]);
    }
    return { id: row.id, created: false };
  }
  const status: RegistryStatus = input.provider === "unknown" ? "unsupported" : "proposed";
  const rows = await db.query<{ id: number }>(
    `INSERT INTO sources (company_id, provider, board_identifier, endpoint, careers_url, discovery_method, registry_status,
                          discovery_signal, discovery_evidence, confirmed_at, confirmation_evidence, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, 'discover-ats', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [input.companyId, input.provider, input.boardIdentifier, input.endpoint, input.careersUrl, status,
      input.signal, input.evidence, input.confirmationEvidence ? now : null, input.confirmationEvidence ?? null, now, now],
  );
  return { id: rows[0].id, created: true };
}

/** Records a live-probe confirmation on a source that has none yet. */
export async function confirmSource(db: DbDriver, id: number, evidence: string, now: string): Promise<boolean> {
  const rows = await db.query<{ id: number }>(
    "UPDATE sources SET confirmed_at = ?, confirmation_evidence = ? WHERE id = ? AND confirmed_at IS NULL RETURNING id",
    [now, evidence, id],
  );
  return rows.length > 0;
}

export async function getSource(db: DbDriver, id: number): Promise<SourceRow | null> {
  return (await db.query<SourceRow>(`${SOURCE_SELECT} WHERE s.id = ?`, [id]))[0] ?? null;
}

/** Why a source cannot be promoted, or null when the promotion rule is satisfied. */
export function promotionBlocker(s: SourceRow): string | null {
  if (s.registryStatus === "enabled") return null; // already enabled: idempotent no-op
  if (s.registryStatus !== "proposed") return `registry_status is '${s.registryStatus}', only a proposed source can be promoted`;
  if (s.provider === "unknown") return "provider is unknown: no adapter can scan it";
  if (!s.endpoint) return "no scannable endpoint recorded";
  if (!s.confirmedAt) return "not confirmed by a live probe (a found URL is not ATS confirmation)";
  return null;
}

export type PromotionOutcome =
  | { outcome: "promoted" | "already_enabled"; id: number }
  | { outcome: "refused" | "not_found"; id: number; reason: string };

/** The explicit promotion rule: proposed + known provider + endpoint + live confirmation -> enabled. */
export async function promoteSource(db: DbDriver, id: number, actor: string, now: string): Promise<PromotionOutcome> {
  return db.transaction(async (tx) => {
    const s = await getSource(tx, id);
    if (!s) return { outcome: "not_found", id, reason: "no such source" };
    const blocker = promotionBlocker(s);
    if (blocker) return { outcome: "refused", id, reason: blocker };
    if (s.registryStatus === "enabled") return { outcome: "already_enabled", id };
    await tx.exec("UPDATE sources SET registry_status = 'enabled', promoted_at = ?, promoted_by = ? WHERE id = ? AND registry_status = 'proposed'", [now, actor, id]);
    return { outcome: "promoted", id };
  });
}

/** Proposed sources that satisfy the promotion rule, oldest first. */
export async function listPromotable(db: DbDriver): Promise<SourceRow[]> {
  return db.query<SourceRow>(
    `${SOURCE_SELECT} WHERE s.registry_status = 'proposed' AND s.provider <> 'unknown' AND s.endpoint IS NOT NULL
       AND s.confirmed_at IS NOT NULL ORDER BY s.id`,
  );
}

/** Proposed sources a live probe has not looked at yet (provider known, endpoint present). */
export async function listUnconfirmed(db: DbDriver, limit: number): Promise<SourceRow[]> {
  return db.query<SourceRow>(
    `${SOURCE_SELECT} WHERE s.registry_status = 'proposed' AND s.provider <> 'unknown' AND s.endpoint IS NOT NULL
       AND s.confirmed_at IS NULL ORDER BY s.id LIMIT ?`,
    [limit],
  );
}

export async function listSourcesByStatus(db: DbDriver, status: RegistryStatus, limit: number): Promise<SourceRow[]> {
  return db.query<SourceRow>(`${SOURCE_SELECT} WHERE s.registry_status = ? ORDER BY s.id LIMIT ?`, [status, limit]);
}

export interface RunCounters {
  signalsRead: number;
  candidates: number;
  proposedCreated: number;
  refreshed: number;
  /** Signals a provider recognised but whose detect() only echoes the posting URL: no board identity, no row. */
  noBoard: number;
  confirmed: number;
  errors: number;
}

/** Marks a stale `running` row (crashed run) as failed so the next run can start. Returns how many. */
export async function closeStaleRuns(db: DbDriver, olderThanIso: string, now: string): Promise<number> {
  const rows = await db.query<{ id: number }>(
    `UPDATE discovery_runs SET status = 'failed', finished_at = ?, error_message = 'interrupted: no outcome recorded'
     WHERE status = 'running' AND started_at < ? RETURNING id`,
    [now, olderThanIso],
  );
  return rows.length;
}

/** Starts a run; null when another run is still `running` (the partial unique index). */
export async function startRun(db: DbDriver, runId: string, trigger: "scheduler" | "manual", now: string): Promise<number | null> {
  try {
    const rows = await db.query<{ id: number }>(
      "INSERT INTO discovery_runs (run_id, trigger, status, started_at) VALUES (?, ?, 'running', ?) RETURNING id",
      [runId, trigger, now],
    );
    return rows[0].id;
  } catch (err) {
    if (/UNIQUE constraint failed/i.test((err as Error).message)) return null;
    throw err;
  }
}

export async function finishRun(db: DbDriver, id: number, status: Exclude<RunStatus, "running">, c: RunCounters, errorMessage: string | null, now: string): Promise<void> {
  await db.exec(
    `UPDATE discovery_runs SET status = ?, finished_at = ?, signals_read = ?, candidates = ?, proposed_created = ?, refreshed = ?,
       no_board = ?, confirmed = ?, errors = ?, error_message = ? WHERE id = ?`,
    [status, now, c.signalsRead, c.candidates, c.proposedCreated, c.refreshed, c.noBoard, c.confirmed, c.errors, errorMessage, id],
  );
}
