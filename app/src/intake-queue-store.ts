// src/intake-queue-store.ts — the Unified Intake Queue (`intake_items`), Taiga
// SCOPE Story #190 / Task #209, Epic #186, ADR-0043 arrows A1-A3. Born in
// TypeScript on DbDriver (ADR-0031/0037). The only code that reads or writes
// `intake_items`.
//
// Contract (src/lib/pipeline-registry.ts is the source of truth for the status
// vocabulary):
//  - A collector only INSERTS (enqueue*). Re-collecting the same
//    (source_kind, origin_ref) is a no-op that returns the existing item.
//  - A worker CLAIMS items (pending, or retry whose time has come) under a
//    lease. A lease that expires means the worker died: the item goes back to
//    retry, or to failed once `maxAttempts` claims were spent, so a poison item
//    cannot crash-loop forever.
//  - A worker COMPLETES an item it still holds. `completeIntakeItem` is ONE
//    guarded UPDATE, so it composes inside the caller's own `db.transaction`
//    (Extraction commits its opportunities and the item's new status together).
//  - No row is ever deleted. A payload is cleared only by `compactConfirmedIntakePayloads`, only for
//    `success` items (downstream confirmed) older than the retention period (PO decision, Story #197);
//    the key and payload_hash stay, so a re-delivery is still recognized.
import { createHash } from "node:crypto";
import type { DbDriver } from "./db/driver.ts";
import type { StageStatus } from "./lib/pipeline-registry.ts";

export type IntakeSourceKind = "email" | "ats";
export type IntakeExtractionStatus = "ok" | "partial" | "unrecognized";

/** Error recorded on a row; the shape ADR-0043 arrow A3 requires. */
export interface IntakeError {
  class: string;
  retryable: boolean;
  message: string;
  stage: string;
}

export interface NewIntakeItem {
  sourceKind: IntakeSourceKind;
  /** Natural key of the thing collected (Gmail message id [+ link index], or provider+job id / canonical url). */
  originRef: string;
  providerHint?: string | null;
  /** Collector name and version, e.g. "gmail-intake@1". */
  collector: string;
  collectedAt?: string;
  originTimestamp?: string | null;
  contentType: string;
  payload?: string | null;
  payloadRef?: string | null;
  /** Computed from `payload` when omitted; required when there is no inline payload. */
  payloadHash?: string;
}

export interface IntakeItem {
  intakeId: number;
  sourceKind: IntakeSourceKind;
  originRef: string;
  providerHint: string | null;
  collector: string;
  collectedAt: string;
  originTimestamp: string | null;
  contentType: string;
  payload: string | null;
  payloadRef: string | null;
  payloadHash: string;
  status: StageStatus;
  attempts: number;
  nextAttemptAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastError: IntakeError | null;
  extractionStatus: IntakeExtractionStatus | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueResult {
  item: IntakeItem;
  /** false when the key already existed (re-collection): nothing was written. */
  created: boolean;
}

export interface ClaimOptions {
  owner: string;
  limit: number;
  leaseMs: number;
  maxAttempts?: number;
  now?: Date;
  /** Claim only items of this collector kind; a consumer of one kind must not take the other's items. */
  sourceKind?: IntakeSourceKind;
  /** Claim only items whose origin_ref starts with this prefix (a collector that scopes its items to one run). */
  originRefPrefix?: string;
}

export type CompleteOutcome =
  | { status: "success" | "partial"; extractionStatus?: IntakeExtractionStatus; error?: IntakeError }
  | { status: "failed"; error: IntakeError }
  | { status: "retry"; error: IntakeError; retryAt?: Date; maxAttempts?: number };

/** Claims spent before an item stops being retried. Provisional default, a parameter of claim/complete. */
export const DEFAULT_MAX_ATTEMPTS = 5;

/** Exponential backoff, 1 minute doubling up to 1 hour. Provisional, used when a retry gives no explicit time. */
export function retryDelayMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
}

interface IntakeRow {
  intake_id: number;
  source_kind: IntakeSourceKind;
  origin_ref: string;
  provider_hint: string | null;
  collector: string;
  collected_at: string;
  origin_timestamp: string | null;
  content_type: string;
  payload: string | null;
  payload_ref: string | null;
  payload_hash: string;
  status: StageStatus;
  attempts: number;
  next_attempt_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  last_error: string | null;
  extraction_status: IntakeExtractionStatus | null;
  created_at: string;
  updated_at: string;
}

function toItem(r: IntakeRow): IntakeItem {
  return {
    intakeId: Number(r.intake_id),
    sourceKind: r.source_kind,
    originRef: r.origin_ref,
    providerHint: r.provider_hint,
    collector: r.collector,
    collectedAt: r.collected_at,
    originTimestamp: r.origin_timestamp,
    contentType: r.content_type,
    payload: r.payload,
    payloadRef: r.payload_ref,
    payloadHash: r.payload_hash,
    status: r.status,
    attempts: Number(r.attempts),
    nextAttemptAt: r.next_attempt_at,
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    lastError: r.last_error ? (JSON.parse(r.last_error) as IntakeError) : null,
    extractionStatus: r.extraction_status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const iso = (d: Date) => d.toISOString();

function payloadHashOf(item: NewIntakeItem): string {
  if (item.payloadHash) return item.payloadHash;
  if (item.payload == null) throw new Error("intake item needs payloadHash when it has no inline payload");
  return createHash("sha256").update(item.payload).digest("hex");
}

export async function getIntakeItem(db: DbDriver, intakeId: number): Promise<IntakeItem | null> {
  const rows = await db.query<IntakeRow>("SELECT * FROM intake_items WHERE intake_id = ?", [intakeId]);
  return rows[0] ? toItem(rows[0]) : null;
}

export async function getIntakeItemByKey(db: DbDriver, sourceKind: IntakeSourceKind, originRef: string): Promise<IntakeItem | null> {
  const rows = await db.query<IntakeRow>("SELECT * FROM intake_items WHERE source_kind = ? AND origin_ref = ?", [sourceKind, originRef]);
  return rows[0] ? toItem(rows[0]) : null;
}

/** One INSERT, atomic by itself. Safe to call inside a caller's transaction. */
export async function enqueueIntakeItem(db: DbDriver, item: NewIntakeItem, now: Date = new Date()): Promise<EnqueueResult> {
  const ts = iso(now);
  const inserted = await db.query<{ intake_id: number }>(
    `INSERT INTO intake_items
       (source_kind, origin_ref, provider_hint, collector, collected_at, origin_timestamp,
        content_type, payload, payload_ref, payload_hash, status, attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
     ON CONFLICT (source_kind, origin_ref) DO NOTHING
     RETURNING intake_id`,
    [
      item.sourceKind, item.originRef, item.providerHint ?? null, item.collector, item.collectedAt ?? ts,
      item.originTimestamp ?? null, item.contentType, item.payload ?? null, item.payloadRef ?? null,
      payloadHashOf(item), ts, ts,
    ],
  );
  const stored = inserted[0]
    ? await getIntakeItem(db, Number(inserted[0].intake_id))
    : await getIntakeItemByKey(db, item.sourceKind, item.originRef);
  if (!stored) throw new Error(`intake item vanished after enqueue: ${item.sourceKind}/${item.originRef}`);
  return { item: stored, created: inserted.length === 1 };
}

/**
 * Enqueues every item in ONE transaction: the hand-over unit of a collector
 * (all items of one Gmail message, or of one fetched ATS batch). Either all are
 * committed or none, so the collector may advance its own checkpoint only after
 * this resolves. Do not call inside another transaction; use enqueueIntakeItem.
 */
export async function enqueueIntakeItems(db: DbDriver, items: NewIntakeItem[], now: Date = new Date()): Promise<EnqueueResult[]> {
  return db.transaction(async (tx) => {
    const out: EnqueueResult[] = [];
    for (const item of items) out.push(await enqueueIntakeItem(tx, item, now));
    return out;
  });
}

/**
 * Claims up to `limit` items under a lease in one transaction. PostgreSQL serializes
 * writers through its immediate transaction; PostgreSQL locks only the selected rows
 * with FOR UPDATE SKIP LOCKED so concurrent workers claim disjoint batches. First
 * returns expired leases to retry/failed, then moves pending / due retry items to running.
 */
export async function claimIntakeItems(db: DbDriver, opts: ClaimOptions): Promise<IntakeItem[]> {
  const now = opts.now ?? new Date();
  const ts = iso(now);
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  return db.transaction(async (tx) => {
    const expired = await tx.query<IntakeRow>(
      `SELECT * FROM intake_items
        WHERE status = 'running' AND lease_expires_at <= ?
        ${tx.kind === "postgres" ? "FOR UPDATE SKIP LOCKED" : ""}`,
      [ts],
    );
    for (const row of expired) {
      const exhausted = Number(row.attempts) >= maxAttempts;
      const error: IntakeError = {
        class: "lease_expired",
        retryable: !exhausted,
        message: `worker ${row.lease_owner ?? "?"} did not complete before its lease expired`,
        stage: "opportunity-extraction",
      };
      await tx.exec(
        `UPDATE intake_items SET status = ?, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
                last_error = ?, updated_at = ? WHERE intake_id = ? AND status = 'running'`,
        [exhausted ? "failed" : "retry", exhausted ? null : ts, JSON.stringify(error), ts, row.intake_id],
      );
    }

    const due = await tx.query<{ intake_id: number }>(
      `SELECT intake_id FROM intake_items
        WHERE (status = 'pending' OR (status = 'retry' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)))
          ${opts.sourceKind ? "AND source_kind = ?" : ""}
          ${opts.originRefPrefix ? "AND substr(origin_ref, 1, ?) = ?" : ""}
        ORDER BY collected_at, intake_id LIMIT ?
        ${tx.kind === "postgres" ? "FOR UPDATE SKIP LOCKED" : ""}`,
      [
        ts,
        ...(opts.sourceKind ? [opts.sourceKind] : []),
        ...(opts.originRefPrefix ? [opts.originRefPrefix.length, opts.originRefPrefix] : []),
        opts.limit,
      ],
    );
    if (due.length === 0) return [];
    const ids = due.map((r) => Number(r.intake_id));
    const claimed = await tx.query<IntakeRow>(
      `UPDATE intake_items SET status = 'running', attempts = attempts + 1, next_attempt_at = NULL,
              lease_owner = ?, lease_expires_at = ?, updated_at = ?
        WHERE intake_id IN (${ids.map(() => "?").join(",")})
        RETURNING *`,
      [opts.owner, iso(new Date(now.getTime() + opts.leaseMs)), ts, ...ids],
    );
    return claimed.map(toItem).sort((a, b) => a.collectedAt.localeCompare(b.collectedAt) || a.intakeId - b.intakeId);
  });
}

/**
 * Records the outcome of an item the caller still holds (status 'running' and
 * its own lease owner). The final UPDATE is guarded by that ownership, so it is
 * atomic by itself, composable inside the caller's transaction, and writes
 * nothing when the lease was lost to another worker: the stored status is
 * returned, or null, and the caller must then discard its own result. A 'retry'
 * whose attempts are spent becomes 'failed'.
 */
export async function completeIntakeItem(
  db: DbDriver,
  intakeId: number,
  owner: string,
  outcome: CompleteOutcome,
  now: Date = new Date(),
): Promise<StageStatus | null> {
  return db.transaction(async (tx) => {
    const held = await tx.query<{ attempts: number }>(
      "SELECT attempts FROM intake_items WHERE intake_id = ? AND status = 'running' AND lease_owner = ?",
      [intakeId, owner],
    );
    if (held.length === 0) return null;
    const attempts = Number(held[0].attempts);

    let status: StageStatus = outcome.status;
    let nextAttemptAt: string | null = null;
    if (outcome.status === "retry") {
      if (attempts >= (outcome.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) status = "failed";
      else nextAttemptAt = iso(outcome.retryAt ?? new Date(now.getTime() + retryDelayMs(attempts)));
    }
    const error = "error" in outcome && outcome.error ? JSON.stringify(outcome.error) : null;
    const extraction = outcome.status === "success" || outcome.status === "partial" ? (outcome.extractionStatus ?? null) : null;

    const rows = await tx.query<{ status: StageStatus }>(
      `UPDATE intake_items SET status = ?, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
              last_error = ?, extraction_status = ?, updated_at = ?
        WHERE intake_id = ? AND status = 'running' AND lease_owner = ?
        RETURNING status`,
      [status, nextAttemptAt, error, extraction, iso(now), intakeId, owner],
    );
    return rows[0]?.status ?? null;
  });
}

export interface StrandedOptions {
  sourceKind: IntakeSourceKind;
  /** Items whose origin_ref starts with this prefix belong to the caller's own run and are never touched. */
  excludeOriginRefPrefix: string;
  /** Only items collected before this instant: an item younger than a worker's lease may belong to a live run. */
  collectedBefore: Date;
  error: IntakeError;
  now?: Date;
}

/**
 * Explicitly closes, as `failed` with a structured error, the unclaimed (pending or retry) items of a
 * kind that another run left behind. Nothing is deleted: the payload and key stay (a payload is cleared
 * only once the item succeeded, see compactConfirmedIntakePayloads). Returns how many items were closed.
 */
export async function failStrandedIntakeItems(db: DbDriver, opts: StrandedOptions): Promise<number> {
  const rows = await db.query<{ intake_id: number }>(
    `UPDATE intake_items SET status = 'failed', next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
            last_error = ?, updated_at = ?
      WHERE source_kind = ? AND status IN ('pending', 'retry') AND collected_at < ?
        AND substr(origin_ref, 1, ?) <> ?
      RETURNING intake_id`,
    [JSON.stringify(opts.error), iso(opts.now ?? new Date()), opts.sourceKind, iso(opts.collectedBefore), opts.excludeOriginRefPrefix.length, opts.excludeOriginRefPrefix],
  );
  return rows.length;
}

export interface UnfiledEmailItem {
  messageId: string;
  payload: string | null;
  contentType: string;
  extractionStatus: IntakeExtractionStatus;
  updatedAt: string;
  /** The label recorded by the last filing; null when never filed (or gone from the mailbox). */
  filedLabel: string | null;
}

/**
 * E-mail items that extraction finished and that were not filed since (src/gmail-filing.ts), newest first.
 * `failed` items are left out: SCOPE could not read them, so their mail stays where it is. The id check
 * keeps rows that did not come from Gmail away from the mailbox. `beforeFirstFiling`: the filing table does not
 * exist yet (a preview on a database not migrated), so nothing was filed.
 */
export async function listUnfiledEmailItems(db: DbDriver, limit: number, beforeFirstFiling = false): Promise<UnfiledEmailItem[]> {
  const rows = await db.query<{ origin_ref: string; payload: string | null; content_type: string; extraction_status: IntakeExtractionStatus; updated_at: string; label: string | null }>(
    `SELECT i.origin_ref, i.payload, i.content_type, i.extraction_status, i.updated_at, f.label
       FROM intake_items i LEFT JOIN ${beforeFirstFiling ? "(SELECT NULL::text AS message_id, NULL::text AS label, NULL::timestamptz AS item_updated_at)" : "gmail_filed_messages"} f ON f.message_id = i.origin_ref
      WHERE i.source_kind = 'email' AND i.status IN ('success', 'partial') AND i.extraction_status IS NOT NULL
        AND i.origin_ref ~ '^[0-9a-f]{16}$' AND (f.message_id IS NULL OR f.item_updated_at < i.updated_at)
      ORDER BY i.updated_at DESC, i.intake_id DESC LIMIT ?`,
    [limit],
  );
  return rows.map((r) => ({ messageId: r.origin_ref, payload: r.payload, contentType: r.content_type, extractionStatus: r.extraction_status, updatedAt: r.updated_at, filedLabel: r.label }));
}

/** Row count per status, for Health and for gate evidence. */
export async function countIntakeItemsByStatus(db: DbDriver): Promise<Record<string, number>> {
  const rows = await db.query<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM intake_items GROUP BY status");
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

/**
 * Retention (PO decision, Taiga Story #197): clears the payload of items whose downstream stages are
 * confirmed (`success`) and whose last update is older than `retentionDays`. Items that are pending,
 * running, retry, partial or failed keep their payload, because a retry or a re-extraction may need it.
 * The row, its key (source_kind, origin_ref) and payload_hash are never touched, so re-collecting the
 * same thing is still a no-op. Returns how many payloads were cleared; a second call clears nothing.
 */
export async function compactConfirmedIntakePayloads(db: DbDriver, retentionDays: number, now: Date = new Date()): Promise<number> {
  const cutoff = iso(new Date(now.getTime() - retentionDays * 86_400_000));
  const rows = await db.query<{ intake_id: number }>(
    `UPDATE intake_items SET payload = NULL, payload_ref = NULL
      WHERE status = 'success' AND updated_at < ? AND (payload IS NOT NULL OR payload_ref IS NOT NULL)
      RETURNING intake_id`,
    [cutoff],
  );
  return rows.length;
}
