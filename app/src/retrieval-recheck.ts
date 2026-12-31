// src/retrieval-recheck.ts — Taiga SCOPE Task #786 / Issue #821: the canonical per-posting RECHECK request of the Retrieval domain.
// A human or a signal asks for a fresh extraction of ONE posting. This module owns the request: dedup by posting + condition, the explicit
// confirmation needed to re-open a proven-terminal record, the before snapshot and the governed retry record (never a direct host call).
// Persistence is the existing retrieval_rechecks table, kept as the DURABLE (temporary) store of the request; the settlement rules (identity
// repair, downgrade) now live here too (case reads, settlement, per-attempt hook, catch-up), moved unchanged; src/reevaluation.ts is a thin
// compatibility wrapper for the existing API/MCP/UI contracts.
import type { DbDriver } from "./db/driver.ts";
import { onboardingScopeOf, readOnboardingPolicy } from "./onboarding-eligibility-store.ts";
import { getBoardEvidence, setBoardEvidence } from "./board-evidence-store.ts";
import { getLane, laneStateOf, parkLane } from "./lane-strategy-catalog.ts";
import { getRetry, registerRetry, retryNow } from "./retrieval-retry-store.ts";
import { repairPostingIdentity } from "./posting-identity-repair.ts";
import { retrievalIdKey } from "./posting-identity-guard.ts";

export type CaseStatus = "queued" | "running" | "done";
export const REEVALUATION_REASON = "reevaluation";

export interface ReevaluationCase {
  id: number;
  postingId: number;
  provider: string;
  board: string | null;
  condition: string;
  status: CaseStatus;
  outcome: string | null;
  requestedBy: string;
  confirmedTerminal: boolean;
  before: Record<string, unknown>;
  after: Record<string, unknown> | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface CaseRow {
  id: number; posting_id: number; provider: string; board: string | null; condition: string; status: CaseStatus; outcome: string | null;
  requested_by: string; confirmed_terminal: number; before_snapshot: string; after_snapshot: string | null; created_at: string; finished_at: string | null;
}
export const toCase = (r: CaseRow): ReevaluationCase => ({
  id: r.id, postingId: r.posting_id, provider: r.provider, board: r.board, condition: r.condition, status: r.status, outcome: r.outcome,
  requestedBy: r.requested_by, confirmedTerminal: r.confirmed_terminal === 1, before: JSON.parse(r.before_snapshot) as Record<string, unknown>,
  after: r.after_snapshot ? (JSON.parse(r.after_snapshot) as Record<string, unknown>) : null, createdAt: r.created_at, finishedAt: r.finished_at,
});

export async function getCase(db: DbDriver, id: number): Promise<ReevaluationCase | null> {
  const rows = await db.query<CaseRow>("SELECT * FROM retrieval_rechecks WHERE id = ?", [id]);
  return rows[0] ? toCase(rows[0]) : null;
}

export async function postingView(db: DbDriver, postingId: number): Promise<{ url: string | null; title: string; company: string | null; queueState: string; hold: string | null } | null> {
  const rows = await db.query<{ url: string | null; title: string; company: string | null; queue_state: string; hold: string | null }>(
    `SELECT ps.canonical_url AS url, p.title, c.name AS company, p.queue_state, p.onboarding_hold AS hold
       FROM postings p LEFT JOIN companies c ON c.id = p.company_id
       LEFT JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
      WHERE p.id = ?`, [postingId]);
  const r = rows[0];
  return r ? { url: r.url, title: r.title, company: r.company, queueState: r.queue_state, hold: r.hold } : null;
}

/** The state of a posting as a case sees it: identity, eligibility and the last retrieval record. Plain JSON, never rewritten. */
export async function snapshotOf(db: DbDriver, postingId: number): Promise<Record<string, unknown>> {
  const v = await postingView(db, postingId);
  const rec = await getRetry(db, postingId);
  return {
    title: v?.title ?? null, company: v?.company ?? null, queueState: v?.queueState ?? null, onboardingHold: v?.hold ?? null, url: v?.url ?? null,
    retryRecord: rec ? { status: rec.status, failureClass: rec.failureClass, reason: rec.reason, httpStatus: rec.httpStatus, attemptCount: rec.attemptCount } : null,
  };
}

export const isTerminal = (rec: { status: string; httpStatus: number | null } | null): boolean =>
  !!rec && (rec.status === "expired" || (rec.status === "unverifiable" && (rec.httpStatus === 404 || rec.httpStatus === 410)));

export type RequestResult =
  | { kind: "created" | "existing"; case: ReevaluationCase }
  | { kind: "refused"; reason: "posting_not_found" | "terminal_needs_confirmation" | "no_url" };

/**
 * Opens (or reuses) the case of `postingId` for `condition`. A posting whose last retrieval proved it gone (expired, 404/410)
 * is re-fetched only on `confirmTerminal` (an explicit human confirmation). The fetch itself is queued in the governed lane.
 */
export async function requestPostingRecheck(
  db: DbDriver,
  input: { postingId: number; condition: string; requestedBy: string; confirmTerminal?: boolean; now: string },
): Promise<RequestResult> {
  const view = await postingView(db, input.postingId);
  if (!view) return { kind: "refused", reason: "posting_not_found" };
  if (!view.url) return { kind: "refused", reason: "no_url" };
  const result = await db.transaction(async (tx) => {
    const open = await tx.query<CaseRow>("SELECT * FROM retrieval_rechecks WHERE posting_id = ? AND condition = ? AND status IN ('queued','running')", [input.postingId, input.condition]);
    if (open[0]) return { kind: "existing", case: toCase(open[0]) } as RequestResult;
    const rec = await getRetry(tx, input.postingId);
    if (isTerminal(rec) && !input.confirmTerminal) return { kind: "refused", reason: "terminal_needs_confirmation" } as RequestResult;
    const scope = onboardingScopeOf(view.url!);
    const before = await snapshotOf(tx, input.postingId);
    const rows = await tx.query<{ id: number }>(
      `INSERT INTO retrieval_rechecks (posting_id, provider, board, condition, status, requested_by, confirmed_terminal, before_snapshot, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?) RETURNING id`,
      [input.postingId, scope.provider, scope.board, input.condition, input.requestedBy, Boolean(input.confirmTerminal), JSON.stringify(before), input.now],
    );
    // Governed lane: a retry record due now. An existing pending/throttled record is left alone (it is already queued, and
    // a throttled one keeps its own backoff); a settled one is re-opened through the supported manual retry.
    if (!rec) await registerRetry(tx, { postingId: input.postingId, provider: scope.provider === "unknown" ? "unknown" : new URL(view.url!).hostname.replace(/^www\./, ""), failureClass: "reevaluation", reason: REEVALUATION_REASON, now: input.now });
    // The one exceptional path: a proven-expired record is re-opened only here, and only after the explicit confirmation above.
    if (rec && rec.status === "expired") {
      await tx.exec(
        `UPDATE retrieval_retries SET status = 'pending', next_retry_at = ?, attempt_count = 0, retry_exhausted = FALSE, retry_cycle = retry_cycle + 1,
                reason = 'reevaluation_confirm', first_attempt_at = ?, last_attempt_at = NULL, updated_at = ? WHERE posting_id = ?`, [input.now, input.now, input.now, input.postingId]);
    }
    return { kind: "created", case: (await getCase(tx, rows[0].id))!, reopen: !!rec && rec.status !== "pending" && rec.status !== "throttled" && rec.status !== "expired" } as RequestResult & { reopen: boolean };
  });
  // retryNow opens its own transaction (they do not nest): a settled record is re-opened once the case is committed.
  if (result.kind === "created" && (result as { reopen?: boolean }).reopen) await retryNow(db, [input.postingId], input.now);
  return result.kind === "created" ? { kind: "created", case: result.case } : result;
}

export const RECHECK_STATUSES: readonly CaseStatus[] = ["queued", "running", "done"];

/** Retrieval-domain read of the posting rechecks (cases), optionally of ONE posting and/or one state. Pure read: nothing is settled here. */
export async function listPostingRechecks(db: DbDriver, q: { postingId?: number; status?: CaseStatus } = {}): Promise<ReevaluationCase[]> {
  const where: string[] = []; const params: (string | number)[] = [];
  if (q.postingId !== undefined) { where.push("posting_id = ?"); params.push(q.postingId); }
  if (q.status !== undefined) { where.push("status = ?"); params.push(q.status); }
  const rows = await db.query<CaseRow>(`SELECT * FROM retrieval_rechecks${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id`, params);
  return rows.map(toCase);
}

export async function listCases(db: DbDriver, status?: CaseStatus): Promise<ReevaluationCase[]> {
  const rows = status
    ? await db.query<CaseRow>("SELECT * FROM retrieval_rechecks WHERE status = ? ORDER BY id", [status])
    : await db.query<CaseRow>("SELECT * FROM retrieval_rechecks ORDER BY id");
  return rows.map(toCase);
}

/** The open (queued/running) cases, optionally only those of one posting (every condition of it). */
async function listOpenCases(db: DbDriver, postingId?: number): Promise<ReevaluationCase[]> {
  const rows = postingId === undefined
    ? await db.query<CaseRow>("SELECT * FROM retrieval_rechecks WHERE status <> 'done' ORDER BY id")
    : await db.query<CaseRow>("SELECT * FROM retrieval_rechecks WHERE status <> 'done' AND posting_id = ? ORDER BY id", [postingId]);
  return rows.map(toCase);
}

/** Latest stored retrieval evidence of a posting: the page title/company the guard saw and whether the id was proven. */
async function latestEvidence(db: DbDriver, postingId: number, since: string): Promise<{ title: string | null; company: string | null; idProof: boolean; jobKey: string | null } | null> {
  const rows = await db.query<{ payload: string | null }>(
    `SELECT s.payload FROM posting_snapshots s JOIN posting_sources x ON x.id = s.posting_source_id
      WHERE x.posting_id = ? AND s.content_type = 'application/vnd.scope.retrieval+json' AND s.captured_at >= ?
      ORDER BY s.id DESC LIMIT 1`, [postingId, since]);
  if (!rows[0]?.payload) return null;
  try {
    const p = JSON.parse(rows[0].payload) as { evidence?: { idProof?: boolean; foundKey?: string | null }; page?: { titles?: string[]; company?: string | null } };
    return { title: p.page?.titles?.[0] ?? null, company: p.page?.company ?? null, idProof: p.evidence?.idProof === true, jobKey: p.evidence?.foundKey ?? null };
  } catch { return null; }
}

/** Ladder evidence (rung/signal/stage) of the newest liveness event written since the case opened, or null (events before v38). */
async function latestLadderEvidence(db: DbDriver, postingId: number, since: string): Promise<unknown> {
  const rows = await db.query<{ evidence: string | null }>(
    "SELECT evidence FROM liveness_events WHERE posting_id = ? AND checked_at >= ? AND evidence IS NOT NULL ORDER BY id DESC LIMIT 1", [postingId, since]);
  if (!rows[0]?.evidence) return null;
  try {
    const e = JSON.parse(rows[0].evidence) as { rung?: string; stage?: string; signal?: string; ladder?: { rung?: string; stage?: string; signal?: string } };
    const l = e.ladder ?? e;
    return typeof l.rung === "string" ? { rung: l.rung, stage: l.stage ?? null, signal: l.signal ?? null } : null;
  } catch { return null; }
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export interface SettleSummary { settled: { caseId: number; outcome: string }[]; running: number; waiting: number }

/**
 * Settles every open case from the state the governed lane left. `queued` -> `running` once the lane attempted the posting;
 * `done` with an outcome when the record is gone (verified) or terminal. Idempotent: running it twice settles nothing new.
 */
export async function settleReevaluationCases(db: DbDriver, now: string, scope: { postingId?: number } = {}): Promise<SettleSummary> {
  const policy = await readOnboardingPolicy(db);
  const out: SettleSummary = { settled: [], running: 0, waiting: 0 };
  for (const c of await listOpenCases(db, scope.postingId)) {
    const rec = await getRetry(db, c.postingId);
    const attempted = !!rec && rec.attemptCount > 0 && (rec.lastAttemptAt ?? "") >= c.createdAt;
    if (rec && (rec.status === "pending" || rec.status === "throttled")) {
      // Still in the lane. A 429 only means "later"; it is never an outcome and never evidence about the provider.
      if (attempted && c.status === "queued") {
        await db.query("UPDATE retrieval_rechecks SET status = 'running', started_at = ? WHERE id = ?", [now, c.id]);
        out.running++;
      } else out.waiting++;
      continue;
    }
    let outcome: string;
    let reconciled: { from: string; to: string } | null = null;
    if (!rec) {
      outcome = "verified";
      const ev = await latestEvidence(db, c.postingId, c.createdAt);
      const view = await postingView(db, c.postingId);
      // Cause-level title reconciliation: the id proof names the job, the page names its real title, and the stored title is
      // a different string. The evidence-gated repair writes the page title with a snapshot of what it replaced.
      if (ev?.idProof && ev.jobKey && ev.title && ev.company && view && norm(ev.title) !== norm(view.title) && retrievalIdKey(view.url) === ev.jobKey) {
        const res = await repairPostingIdentity(db, [{
          postingId: c.postingId, expected: { title: view.title, company: view.company }, corrected: { title: ev.title, company: ev.company },
          jobKey: ev.jobKey, evidence: { source: "reevaluation_case", caseId: c.id, idProof: true },
        }], { dryRun: false });
        if (res[0].status === "repaired") { outcome = "title_reconciled"; reconciled = { from: view.title, to: ev.title }; }
      }
    } else if (rec.status === "mismatch") outcome = "mismatch";
    else if (isTerminal(rec)) outcome = "expired";
    else outcome = "unverifiable";

    const after = { ...(await snapshotOf(db, c.postingId)), reconciled, evidence: await latestLadderEvidence(db, c.postingId, c.createdAt) };
    await db.query(
      "UPDATE retrieval_rechecks SET status = 'done', outcome = ?, after_snapshot = ?, started_at = COALESCE(started_at, ?), finished_at = ? WHERE id = ?",
      [outcome, JSON.stringify(after), now, now, c.id],
    );
    out.settled.push({ caseId: c.id, outcome });
    if (outcome === "mismatch" || outcome === "unverifiable") await narrowDowngrade(db, c, policy.downgradeBoards, policy.downgradeWindowHours, now);
  }
  return out;
}

/**
 * Narrowest scope first: the BOARD of the case goes to review. The provider is touched only when distinct boards of it have
 * failed cases inside the window, at the configured threshold. A case without a board (single-tenant provider) never moves
 * the provider by itself.
 */
async function narrowDowngrade(db: DbDriver, c: ReevaluationCase, threshold: number, windowHours: number, now: string): Promise<void> {
  if (c.board) {
    const own = await getBoardEvidence(db, c.provider, c.board);
    if (!own || own.state === "onboarded" || own.state === "canary" || own.state === "pending") {
      await setBoardEvidence(db, { provider: c.provider, board: c.board }, "in_review", { reason: "reevaluation_failed", evidence: JSON.stringify({ caseId: c.id, outcome: c.outcome ?? "failed" }) });
    }
  }
  const since = new Date(Date.parse(now) - windowHours * 3_600_000).toISOString();
  const rows = await db.query<{ n: number }>(
    `SELECT COUNT(DISTINCT board) AS n FROM retrieval_rechecks
      WHERE provider = ? AND board IS NOT NULL AND status = 'done' AND outcome IN ('mismatch','unverifiable') AND finished_at >= ?`, [c.provider, since]);
  if ((rows[0]?.n ?? 0) >= threshold) {
    const prov = await laneStateOf(db, c.provider);
    if (!(await getLane(db, c.provider)) || prov === "onboarded" || prov === "canary") {
      await parkLane(db, c.provider, { reason: "cross_board_reevaluation_failures", evidence: JSON.stringify({ boards: rows[0].n, windowHours }) });
    }
  }
}

/**
 * Task #786 / Issue #821: the governed retrieval path settles the cases of the posting that was just ATTEMPTED (every condition of it), never a scan of
 * all open cases. Settlement is idempotent and a case-table problem must never fail the retrieval that triggered it, so errors are contained and logged;
 * a case left open by such a failure is picked up by {@link reevaluationCatchUp}.
 */
export function reevaluationSettlementHook(log?: (event: string, metadata: Record<string, unknown>) => void) {
  return async (db: DbDriver, postingId: number, now: string): Promise<void> => {
    try { await settleReevaluationCases(db, now, { postingId }); } catch (e) { log?.("reevaluation.settle_failed", { postingId, error: e instanceof Error ? e.message : String(e) }); }
  };
}

/**
 * Catch-up for cases the per-attempt hook could not settle (a contained failure, or a posting that is never attempted again): ONE all-open settle, run by
 * existing lifecycle owners on their own cadence (the onboarding pool's strategy-health maintenance lane). No GET, no new queue, no new table.
 */
export async function reevaluationCatchUp(db: DbDriver, now: string): Promise<SettleSummary> {
  return settleReevaluationCases(db, now);
}
