// src/onboarding-orchestrator.ts — the persistent provider onboarding orchestrator (Taiga SCOPE Story #612, Epic #608,
// Tasks #638-#640, #655). It replaces the chat-driven 1 -> 3 -> 5 -> 10 canary: SCOPE owns the ladder, the run state lives in
// the database (migration v35) and the work is executed by the existing provider-scoped retrieval runner with an EXACT list
// of posting ids. Nothing here depends on a chat, a Claude session or a process staying alive.
//
//   proof         one NEW posting is enough to prove a reusable Strategy; later health comes from normal Execution. Any posting that does not verify
//                 stops the expansion (run `stopped`, provider `in_review`). A clean last rung onboards the provider.
//
// One call to `advanceLane` is ONE step: plan (persisted before execution) -> execute -> evaluate. A restart finds the
// `planned` step and re-executes the same posting ids: it never plans a second step for the same checkpoint.
import { baseLaneStrategy, beginDiscoveryRun, finishDiscoveryRun, getLane, laneStateOf, listLanes, nextLaneStrategy, revalidateCatalogLane, submittedStrategies, parkLane, peekRouteOf, promoteOrHold, recordStrategyAttemptFailed, routeOf, strategyFingerprint } from "./lane-strategy-catalog.ts";
import { getBoardEvidence, listBoardEvidence, setBoardEvidence } from "./board-evidence-store.ts";
import { activateLaneStrategy } from "./provider-recipe-store.ts";
import type { RecipeSpec } from "./provider-recipe.ts";
import { strategyAttemptSucceeded } from "./recipe-engine.ts";
import { offerStructuredDataStrategy } from "./lane-strategy-submission.ts";
import { releasedIds } from "./onboarding-release-adapter.ts";
import type { DbDriver } from "./db/driver.ts";
import {
  onboardingScopeOf, readLaneDenylist, readOnboardingPolicy, type OnboardingPolicy,
} from "./onboarding-eligibility-store.ts";
import { providerLaneKey, type RetrievalAttemptEvent } from "./retrieval-retry-worker.ts";
import { registerRetry, retryNow } from "./retrieval-retry-store.ts";
import { readRetryPolicy } from "./retrieval-retry-config.ts";
import { ORDINARY_RETRIEVAL_BASELINE_SECONDS } from "./retrieval-timing.ts";

/** A settlement that proves the attempted Strategy cannot work here (not an inconclusive or transient cycle). */
const isConclusiveNoStrategy = (reason: string): boolean =>
  reason === "no_reusable_strategy" || reason === "strategy_mismatch" || reason === "ran_out_of_candidates" || reason === "no_candidates" || reason.includes("strategy_reading_failed") || /^rung_\d+_failed(:|$)/.test(reason);

export type RunPhase = "board_sample" | "ladder";
export type RunStatus = "running" | "completed" | "stopped";

/** One reusable-strategy proof is sufficient; progressive canary ladders are retired. */
const DISCOVERY_PROOF_LADDER = [1] as const;

export interface OnboardingRun {
  id: number;
  provider: string;
  status: RunStatus;
  phase: RunPhase;
  rungIndex: number;
  ladder: number[];
  failedBoards: string[];
  stopReason: string | null;
}

export interface StepPlan {
  seq: number;
  phase: RunPhase;
  rungSize: number | null;
  postingIds: number[];
}

/** `throttled`: the lane answered 429 (Story #613). It is a wait, never a failure: it does not stop expansion and never counts toward a downgrade. */
export type PostingVerdict = "verified" | "dead" | "failed" | "pending" | "throttled";
export interface PostingResult {
  postingId: number;
  board: string | null;
  verdict: PostingVerdict;
  /** failure_class/reason/http status of the record the worker left, when the posting did not verify. */
  detail?: string;
  /** pending after an attempt (transient network/stage failure, future next_retry_at): the step waits; it is NOT a 429. */
  retryWait?: boolean;
}

export interface OrchestratorDeps {
  db: DbDriver;
  now(): Date;
  /** Runs the provider-scoped retrieval worker for exactly these postings (and the lane hosts they live on). */
  /** Runs the retrieval cycle for these postings. May report how many were really attempted (a claim refused as paced attempts none). */
  execute(request: { mode?: "execution" | "discovery" | "retry" | "heavy"; capacityLimit?: number; runId: number; stepSeq: number; lanes: string[]; postingIds: number[]; strategy?: { fingerprint: string; spec: RecipeSpec }; onAttempt?: (event: RetrievalAttemptEvent) => void }): Promise<void | { attempted: number; verified?: number }>;
  log?(event: string, metadata?: Record<string, unknown>): void;
}

export type TickOutcome =
  | { action: "skipped"; reason: string }
  | { action: "stepped"; run: OnboardingRun; step: StepPlan; resumed: boolean; results: PostingResult[]; waiting?: boolean }
  | { action: "finished"; run: OnboardingRun }
  /** Known-strategy fast path (Task #684): an onboarded lane's due postings were executed directly; no canary was reopened. */
  | { action: "executed"; lane: string; postingIds: number[]; waiting?: boolean };

/** Postings executed per claim on the known-strategy fast path. */
export const FAST_PATH_BATCH = 10;

interface RunRow {
  id: number; provider: string; status: RunStatus; phase: RunPhase; rung_index: number; ladder: string; failed_boards: string; stop_reason: string | null;
}
const toRun = (r: RunRow): OnboardingRun => ({
  id: r.id, provider: r.provider, status: r.status, phase: r.phase, rungIndex: r.rung_index,
  ladder: JSON.parse(r.ladder) as number[], failedBoards: JSON.parse(r.failed_boards) as string[], stopReason: r.stop_reason,
});

const RUN_COLS = "id, provider, status, phase, rung_index, ladder, failed_boards, stop_reason";

export async function getRun(db: DbDriver, runId: number): Promise<OnboardingRun | null> {
  const rows = await db.query<RunRow>(`SELECT ${RUN_COLS} FROM lane_discovery_runs WHERE id = ?`, [runId]);
  return rows[0] ? toRun(rows[0]) : null;
}

/** Catalog Revalidate (Task #783): stops every running checkpoint of the lane. Runs inside the caller's transaction. */
export async function stopRunningLaneRuns(db: DbDriver, provider: string, reason: string, now: string): Promise<void> {
  await db.query("UPDATE lane_discovery_runs SET status = 'stopped', stop_reason = ?, updated_at = ?, finished_at = ? WHERE provider = ? AND status = 'running'", [reason, now, now, provider]);
}

/** Catalog Delete (Task #783): erases the lane's checkpoints (steps cascade). Runs inside the caller's transaction. */
export async function deleteLaneRuns(db: DbDriver, provider: string): Promise<void> {
  await db.query("DELETE FROM lane_discovery_runs WHERE provider = ?", [provider]);
}

export async function getRunningRun(db: DbDriver, provider: string): Promise<OnboardingRun | null> {
  const rows = await db.query<RunRow>(`SELECT ${RUN_COLS} FROM lane_discovery_runs WHERE provider = ? AND status = 'running'`, [provider]);
  return rows[0] ? toRun(rows[0]) : null;
}

export async function listSteps(db: DbDriver, runId: number): Promise<{ seq: number; phase: RunPhase; rungSize: number | null; postingIds: number[]; status: string; results: PostingResult[] | null }[]> {
  const rows = await db.query<{ seq: number; phase: RunPhase; rung_size: number | null; posting_ids: string; status: string; result: string | null }>(
    "SELECT seq, phase, rung_size, posting_ids, status, result FROM lane_discovery_run_steps WHERE run_id = ? ORDER BY seq", [runId],
  );
  return rows.map((r) => ({ seq: r.seq, phase: r.phase, rungSize: r.rung_size, postingIds: JSON.parse(r.posting_ids) as number[], status: r.status, results: r.result ? (JSON.parse(r.result) as PostingResult[]) : null }));
}

/** Held postings of `provider` that still wait for their first retrieval (a pending retry record), in arrival order. */
/**
 * Held postings that have no retrieval record (the control cohort of the PO decision 2026-10-14: every posting goes through
 * onboarding, already-verified ones included) are invisible to the ladder, which only moves pending retry rows. Registering one
 * is the whole hand-off: the same worker, ladder and guard then retrieve it at the lane's pace.
 */
async function registerHeldWithoutRetry(db: DbDriver, provider: string, nowIso: string): Promise<number> {
  const rows = await db.query<{ id: number; url: string }>(
    `SELECT p.id, ps.canonical_url AS url
       FROM postings p
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
      WHERE p.onboarding_hold IS NOT NULL AND p.onboarding_hold NOT IN ('description_insufficient', 'company_noncanonical') AND p.queue_state = 'pending' AND ps.canonical_url IS NOT NULL AND ps.canonical_url <> ''
        AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)
      ORDER BY p.id`,
  );
  let n = 0;
  const now = nowIso;
  for (const r of rows) {
    if (onboardingScopeOf(r.url).provider !== provider) continue;
    const res = await registerRetry(db, { postingId: r.id, provider: providerLaneKey(r.url), failureClass: "not_fetched", reason: "onboarding_control", now });
    if (res.created) n++;
  }
  return n;
}

export async function candidates(db: DbDriver, provider: string, exclude: Set<number>, nowIso: string): Promise<{ postingId: number; board: string | null }[]> {
  await registerHeldWithoutRetry(db, provider, nowIso);
  const rows = await db.query<{ id: number; url: string }>(
    `SELECT p.id, ps.canonical_url AS url
       FROM postings p
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
       JOIN retrieval_retries rr ON rr.posting_id = p.id AND rr.status IN ('pending','throttled') AND rr.retry_exhausted = FALSE
      WHERE ((p.onboarding_hold IS NOT NULL AND rr.attempt_count = 0) OR rr.next_retry_at IS NULL OR rr.next_retry_at <= ?)
        AND p.queue_state = 'pending' AND ps.canonical_url IS NOT NULL
      ORDER BY p.id`,
    [nowIso],
  );
  const out: { postingId: number; board: string | null }[] = [];
  for (const r of rows) {
    const s = onboardingScopeOf(r.url);
    if (s.provider === provider && !exclude.has(r.id)) out.push({ postingId: r.id, board: s.board });
  }
  return out;
}

const hasBoards = (cs: { board: string | null }[]) => cs.some((c) => c.board !== null);

async function previousIds(db: DbDriver, runId: number): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const st of await listSteps(db, runId)) for (const id of st.postingIds) ids.add(id);
  return ids;
}

/** Board states that may still be expanded in the ladder: sampled clean (canary/onboarded) or not part of the registry yet. */
async function boardIsTrusted(db: DbDriver, provider: string, board: string | null): Promise<boolean> {
  if (!board) return true;
  const rec = await getBoardEvidence(db, provider, board);
  return !rec || rec.state === "canary" || rec.state === "onboarded";
}

/** Verdict of every posting of a finished step, read from the database (not from the worker's summary). */
export async function evaluate(db: DbDriver, provider: string, postingIds: number[], strategyFingerprint?: string | null, proofSince?: string | null): Promise<PostingResult[]> {
  const out: PostingResult[] = [];
  for (const id of postingIds) {
    const row = (await db.query<{ url: string | null; hold: string | null }>(
      `SELECT ps.canonical_url AS url, p.onboarding_hold AS hold FROM postings p
         JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id) WHERE p.id = ?`, [id]))[0];
    const board = row?.url ? onboardingScopeOf(row.url).board : null;
    if (!row) { out.push({ postingId: id, board, verdict: "failed", detail: "posting_missing" }); continue; }
    // An open retry always beats historical liveness evidence. When the worker resolves the retry successfully, however, the posting may
    // still retain a content/company hold: that blocks Pipeline release but must not erase the Strategy proof produced by THIS Discovery step.
    const rec = (await db.query<{ status: string; failure_class: string; reason: string | null; http_status: number | null; attempt_count: number }>(
      "SELECT status, failure_class, reason, http_status, attempt_count FROM retrieval_retries WHERE posting_id = ?", [id]))[0];
    const currentProof = !rec ? (await db.query<{ evidence: string | null }>(
      `SELECT evidence FROM liveness_events WHERE posting_id = ? AND code = 'retrieval_verified'${proofSince ? " AND checked_at >= ?" : ""} ORDER BY id DESC LIMIT 1`,
      proofSince ? [id, proofSince] : [id],
    ))[0] : undefined;
    const released = (await releasedIds(db, [id])).length > 0;
    if (released || currentProof) {
      // Task #893: a run attempting a submitted Strategy counts a posting only when the Strategy's OWN reading succeeded on it (generic identity verification alone proves nothing).
      if (strategyFingerprint) {
        const ev = currentProof?.evidence ?? (await db.query<{ evidence: string | null }>("SELECT evidence FROM liveness_events WHERE posting_id = ? AND code = 'retrieval_verified' ORDER BY id DESC LIMIT 1", [id]))[0]?.evidence;
        if (!strategyAttemptSucceeded(ev ? JSON.parse(ev) : null, strategyFingerprint)) { out.push({ postingId: id, board, verdict: "failed", detail: "strategy_reading_failed" }); continue; }
      }
      out.push({ postingId: id, board, verdict: "verified" }); continue;
    }
    if (!rec) { out.push({ postingId: id, board, verdict: "failed", detail: "no_record_not_verified" }); continue; }
    const detail = `${rec.status}:${rec.failure_class}${rec.reason ? `:${rec.reason}` : ""}${rec.http_status ? `:http_${rec.http_status}` : ""}`;
    if (rec.status === "throttled") { out.push({ postingId: id, board, verdict: "throttled", detail }); continue; }
    // A 404/410 read still waiting for its confirming second read (status pending) is the same correct negative, not a failure.
    const dead = rec.status === "expired" || ((rec.status === "unverifiable" || rec.status === "pending") && (rec.http_status === 404 || rec.http_status === 410));
    // A record that is still pending was not attempted in this step (its posting clock was not due): it is NOT a verdict.
    // A pending record after an attempt is a transient wait (future next_retry_at): the step waits, it is not a lane failure.
    if (!dead && rec.status === "pending" && rec.attempt_count > 0) { out.push({ postingId: id, board, verdict: "pending", detail, retryWait: true }); continue; }
    out.push({ postingId: id, board, verdict: dead ? "dead" : rec.status === "pending" ? "pending" : "failed", detail });
  }
  return out;
}

/**
 * One orchestrator step for `provider`. The orchestrator/pool is the single owner of retrieval execution (Task #837).
 */
export async function advanceLane(deps: OrchestratorDeps, provider: string): Promise<TickOutcome> {
  const { db } = deps;
  const log = deps.log ?? (() => undefined);
  const policy: OnboardingPolicy = await readOnboardingPolicy(db);
  // Task #684: only an explicit deny/quarantine gates a lane.
  if ((await readLaneDenylist(db)).includes(provider)) return { action: "skipped", reason: "lane_denied" };
  const now = deps.now().toISOString();

  let run = await getRunningRun(db, provider);
  // Task #783: a checkpoint resumes only while its run is still the lane's current run. Revalidate/Delete clear current_run_id, so a
  // stale checkpoint is discarded (never resumed, never finished) and the lane is rerouted from the canonical router.
  if (run && (await getLane(db, provider))?.currentRunId !== run.id) {
    await db.query("UPDATE lane_discovery_runs SET status = 'stopped', stop_reason = 'run_revoked', updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'", [now, now, run.id]);
    log("run.revoked", { runId: run.id, provider, where: "resume" });
    run = null;
  }
  if (!run) {
    const state = await laneStateOf(db, provider);
    // A Known Strategy is the canonical router's decision (Execution), not the derived trust label or the mere existence of a recipe:
    // a Revalidated lane stops being picked for Execution at once. Known backlog executes directly, no canary flow.
    if ((await routeOf(db, provider)) === "execution") return executeKnownLane(deps, provider, now);
    // A promoted BOARD recipe is a known strategy for that board only: its due backlog executes directly (resolver
    // board > lane > built-in) without marking the whole lane onboarded; the rest of the lane keeps its own state.
    const boardIds = await dueBoardRecipePostingIds(db, provider, now, FAST_PATH_BATCH);
    if (boardIds.length > 0) {
      await deps.execute({ mode: "execution", runId: 0, stepSeq: Math.floor(Date.parse(now) / 1000), lanes: await laneHosts(db, boardIds), postingIds: boardIds });
      return { action: "executed", lane: provider, postingIds: boardIds, waiting: false };
    }
    // ADR-0072 (Task #705): no blanket age gate. An `in_review` lane (Recovery) with due work is probed again at once; only
    // posting-level next_retry_at may delay work without blocking sibling postings or the lane.
    if (state === "blocked") return { action: "skipped", reason: `provider_${state}` };
    // Historical strategy exhaustion is diagnostic only. Recoverable work never parks: when a posting is due again,
    // start a fresh Discovery cycle and let the posting-owned retry clock govern how often it can be tried.
    let next = await nextLaneStrategy(db, provider);
    if (!next) {
      await revalidateCatalogLane(db, provider, { reason: "automatic_discovery_cycle", now });
      next = await nextLaneStrategy(db, provider);
      log("lane.discovery_cycle_reopened", { provider });
    }
    if (!next) return { action: "skipped", reason: "no_strategy_available" };
    await offerStructuredDataStrategy(db, provider, now);
    next = (await nextLaneStrategy(db, provider))!;
    const found = await candidates(db, provider, new Set(), now);
    if (found.length === 0) return { action: "skipped", reason: "no_candidates" };
    // Adapter-first: providers that expose board identity (Greenhouse/Lever/Ashby) are compiled Adapters and never enter Discovery.
    // New Discovery runs therefore have one phase only. `board_sample` remains readable solely for historical persisted checkpoints.
    const phase: RunPhase = "ladder";
    // Task #893: a submitted Strategy is the Strategy this run attempts; the run records only its fingerprint (the spec lives in the Strategy history).
    // With none, the run can still prove a built-in or an already-active strategy, but never a new one (nothing is inferred from verdicts).
    await db.query(
      "INSERT INTO lane_discovery_runs (provider, status, phase, rung_index, ladder, created_at, updated_at, strategy_fingerprint) VALUES (?, 'running', ?, 0, ?, ?, ?, ?)",
      [provider, phase, JSON.stringify(DISCOVERY_PROOF_LADDER), now, now, next.specJson ? next.fingerprint : null]);
    run = (await getRunningRun(db, provider))!;
    await beginDiscoveryRun(db, provider, run.id, now); // Lane Strategy Catalog: run identity + fencing epoch, the proof a later promotion names
    log("run.started", { runId: run.id, provider, phase, ladder: DISCOVERY_PROOF_LADDER });
  }

  // Resume: a planned step is re-executed with the SAME ids; nothing new is planned.
  const steps = await listSteps(db, run.id);
  const open = steps.find((s) => s.status === "planned");
  let step: StepPlan;
  let resumed = false;
  if (open) {
    step = { seq: open.seq, phase: open.phase, rungSize: open.rungSize, postingIds: open.postingIds };
    resumed = true;
  } else {
    const planned = await planNext(db, run, policy, provider, now);
    if (planned.kind === "finish") return { action: "finished", run: await finishRun(db, run, planned.status, planned.reason, now, log) };
    if (planned.kind === "phase") {
      await db.query("UPDATE lane_discovery_runs SET phase = ?, updated_at = ? WHERE id = ?", [planned.phase, now, run.id]);
      run = (await getRun(db, run.id))!;
      const again = await planNext(db, run, policy, provider, now);
      if (again.kind !== "step") return { action: "finished", run: await finishRun(db, run, again.kind === "finish" ? again.status : "stopped", again.kind === "finish" ? again.reason : "nothing_to_plan", now, log) };
      step = again.step;
    } else step = planned.step;
    await db.query(
      "INSERT INTO lane_discovery_run_steps (run_id, seq, phase, rung_size, posting_ids, status, planned_at) VALUES (?, ?, ?, ?, ?, 'planned', ?)",
      [run.id, step.seq, step.phase, step.rungSize, JSON.stringify(step.postingIds), now],
    );
    log("step.planned", { runId: run.id, seq: step.seq, phase: step.phase, rungSize: step.rungSize, postingIds: step.postingIds });
  }

  const lanes = await laneHosts(db, step.postingIds);
  // Task #893: a run that attempts a submitted Strategy executes exactly that spec (recovered from the Strategy history by the persisted fingerprint, so a restart resumes it).
  const attemptedFp = (await db.query<{ strategy_fingerprint: string | null }>("SELECT strategy_fingerprint FROM lane_discovery_runs WHERE id = ?", [run.id]))[0]?.strategy_fingerprint;
  const attempted = attemptedFp ? (await submittedStrategies(db, provider)).find((x) => x.fingerprint === attemptedFp) : null;
  // Task #893: a fingerprint that no longer resolves to the exact submitted Strategy fails closed; never a silent fallback to another spec or the active recipe.
  if (attemptedFp && !attempted) return { action: "finished", run: await finishRun(db, run, "stopped", "strategy_mismatch", now, log) };
  await deps.execute({ mode: "discovery", runId: run.id, stepSeq: step.seq, lanes, postingIds: step.postingIds, ...(attempted ? { strategy: { fingerprint: attempted.fingerprint, spec: JSON.parse(attempted.specJson) } } : {}) });
  // Task #783: cancellation is cooperative, so authority is re-checked after the network boundary. A run revoked meanwhile applies nothing.
  if ((await getLane(db, provider))?.currentRunId !== run.id) {
    await db.query("UPDATE lane_discovery_runs SET status = 'stopped', stop_reason = 'run_revoked', updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'", [now, now, run.id]);
    log("run.revoked", { runId: run.id, provider, where: "after_execute" });
    return { action: "skipped", reason: "run_revoked" };
  }
  const stepFp = (await db.query<{ strategy_fingerprint: string | null }>("SELECT strategy_fingerprint FROM lane_discovery_runs WHERE id = ?", [run.id]))[0]?.strategy_fingerprint;
  // The fingerprint is part of the execution authority. If it changed while the external read was in flight,
  // the returned evidence cannot prove either identity: fail closed before evaluating or promoting anything.
  if (stepFp !== attemptedFp) return { action: "finished", run: await finishRun(db, run, "stopped", "strategy_mismatch", now, log) };
  const plannedAt = (await db.query<{ planned_at: string }>("SELECT planned_at FROM lane_discovery_run_steps WHERE run_id = ? AND seq = ?", [run.id, step.seq]))[0]?.planned_at ?? null;
  const results = await evaluate(db, provider, step.postingIds, stepFp, plannedAt);
  // A 429 is not a trust signal. Its posting keeps its own retry clock, while provider-wide admission is handled by canonical
  // readiness. The Discovery checkpoint itself closes as inconclusive so one throttled posting cannot pin the lane head; after the
  // short provider hold opens, the next distinct sibling rotates exactly like any other posting-scoped transient result.
  // Board-sample retryWait remains the only checkpoint-local wait because that phase is explicitly board-scoped.
  const waits = (r: PostingResult) => r.retryWait === true && step.phase === "board_sample";
  if (results.some(waits)) {
    log("step.waiting", { runId: run.id, seq: step.seq,
      throttled: results.filter((r) => r.verdict === "throttled").map((r) => r.postingId),
      retryPending: results.filter((r) => r.retryWait).map((r) => r.postingId) });
    return { action: "stepped", run, step, resumed, results, waiting: true };
  }
  const finishedAt = deps.now().toISOString();
  await db.query("UPDATE lane_discovery_run_steps SET status = 'done', result = ?, finished_at = ? WHERE run_id = ? AND seq = ?", [JSON.stringify(results), finishedAt, run.id, step.seq]);
  log("step.done", { runId: run.id, seq: step.seq, verified: results.filter((r) => r.verdict === "verified").length, total: results.length });
  run = await applyResults(db, run, step, results, policy, finishedAt, log);
  return { action: "stepped", run, step, resumed, results };
}

async function laneHosts(db: DbDriver, postingIds: number[]): Promise<string[]> {
  const hosts = new Set<string>();
  for (const id of postingIds) {
    const r = (await db.query<{ url: string | null }>(
      "SELECT ps.canonical_url AS url FROM posting_sources ps WHERE ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = ?)", [id]))[0];
    if (r?.url) hosts.add(providerLaneKey(r.url));
  }
  return [...hosts];
}

type Planned =
  | { kind: "step"; step: StepPlan }
  | { kind: "phase"; phase: RunPhase }
  | { kind: "finish"; status: "completed" | "stopped"; reason: string };

/**
 * Distinct failing postings (with more failures than verified postings) that invalidate a lane's strategy (Task #707). Derived
 * from distinct failed postings rather than a blocking canary ladder; never below 2.
 */
export const systemicFailurePostings = (ladder: number[]): number => Math.max(2, ladder.find((n) => n > 1) ?? 2);
/** A proven-gone posting (404/410 or explicit provider text) is a correct negative of the engine, never lane evidence. */
const isCorrectNegative = (r: PostingResult) => r.verdict === "dead" && /expired_text_explicit|http_(404|410)|unavailable:http_(404|410)/.test(r.detail ?? "");
const isNoPage = (r: PostingResult) => /no_job_page/.test(r.detail ?? "");
/** Negative evidence about the strategy at POSTING scope: not verified, not waiting, not a correct negative, not no_job_page. */
const isBadResult = (r: PostingResult) => r.verdict !== "verified" && r.verdict !== "pending" && r.verdict !== "throttled" && !isCorrectNegative(r) && !isNoPage(r);

/** Postings (over the whole run) that settled the ladder with a conclusive verdict; inconclusive (retryWait) ones are excluded. */
async function ladderConclusive(db: DbDriver, runId: number): Promise<number> {
  let n = 0;
  for (const st of await listSteps(db, runId)) {
    if (st.phase !== "ladder" || st.status !== "done") continue;
    n += (st.results ?? []).filter((r) => !r.retryWait && r.verdict !== "pending" && r.verdict !== "throttled" && !isBadResult(r)).length;
  }
  return n;
}

/** Conclusive postings the ladder needs up to and including the current rung. */
const cumulativeRung = (run: OnboardingRun): number => run.ladder.slice(0, run.rungIndex + 1).reduce((a, b) => a + b, 0);

async function planNext(db: DbDriver, run: OnboardingRun, policy: OnboardingPolicy, provider: string, nowIso: string): Promise<Planned> {
  const steps = await listSteps(db, run.id);
  const seq = steps.length + 1;
  const used = await previousIds(db, run.id);
  const found = await candidates(db, provider, used, nowIso);

  if (run.phase === "board_sample") {
    // Boards already sampled by this run are not sampled again; one posting per board, a batch of boards per step.
    const sampled = new Set(steps.filter((s) => s.phase === "board_sample").flatMap((s) => s.results ?? []).map((r) => r.board));
    const firstOfBoard = new Map<string, number>();
    for (const c of found) if (c.board && !sampled.has(c.board) && !firstOfBoard.has(c.board)) firstOfBoard.set(c.board, c.postingId);
    if (firstOfBoard.size === 0) return { kind: "phase", phase: "ladder" };
    return { kind: "step", step: { seq, phase: "board_sample", rungSize: null, postingIds: [...firstOfBoard.values()].slice(0, 1) } };
  }

  const eligible: number[] = [];
  for (const c of found) if (await boardIsTrusted(db, provider, c.board)) eligible.push(c.postingId);
  // Discovery proves one strategy with one posting at a time. The first valid proof promotes immediately;
  // confidence/health is accumulated later by normal Execution, not by a blocking progressive canary.
  const size = 1;
  if (eligible.length === 0) {
    // The cycle visited every distinct posting of the lane and some were only inconclusive: that is not provider evidence. The
    // run ends WITHOUT parking the lane; a new cycle starts when a posting is due again or a fresh one arrives.
    // Fewer postings than the next rung: validate ALL available evidence instead of waiting for an exact cardinality. A lane with
    // conclusive verified evidence and no systemic invalidation is promoted; otherwise the exhausted cycle is only inconclusive.
    const all = steps.flatMap((st) => st.results ?? []);
    const verified = all.filter((r) => r.verdict === "verified").length;
    const failed = new Set(all.filter(isBadResult).map((r) => r.postingId));
    if (verified > 0 && !(failed.size >= systemicFailurePostings(run.ladder) && failed.size > verified)) return { kind: "finish", status: "completed", reason: "ladder_clean_all_available_evidence" };
    const inconclusive = all.some((r) => r.retryWait || r.verdict === "throttled" || isBadResult(r));
    if (inconclusive) return { kind: "finish", status: "stopped", reason: "cycle_exhausted_inconclusive" };
    return { kind: "finish", status: "stopped", reason: run.rungIndex === 0 ? "no_candidates" : "ran_out_of_candidates" };
  }
  return { kind: "step", step: { seq, phase: "ladder", rungSize: size, postingIds: eligible.slice(0, 1) } };
}

async function applyResults(
  db: DbDriver, run: OnboardingRun, step: StepPlan, results: PostingResult[], policy: OnboardingPolicy, now: string,
  log: (event: string, metadata?: Record<string, unknown>) => void,
): Promise<OnboardingRun> {
  const provider = run.provider;
  const failedBoards = new Set(run.failedBoards);
  const unresolved = results.some((r) => r.verdict === "pending" && !r.retryWait);

  if (step.phase === "board_sample") {
    for (const r of results) {
      if (!r.board || r.verdict === "pending" || r.verdict === "throttled") continue;
      if (r.verdict === "verified") await setBoardEvidence(db, { provider, board: r.board }, "canary", { reason: "board_sample_verified" });
      // dead (404/410/explicit text) is posting-level terminal evidence (Story #680): that posting is Expired by the guard and the
      // board is NOT blocked by it; `blocked` is only external_dependency or security_quarantine.
      else if (r.verdict === "dead") continue;
      else { failedBoards.add(r.board); await setBoardEvidence(db, { provider, board: r.board }, "in_review", { reason: "board_sample_failed", evidence: r.detail }); }
    }
    await db.query("UPDATE lane_discovery_runs SET failed_boards = ?, updated_at = ? WHERE id = ?", [JSON.stringify([...failedBoards]), now, run.id]);
    if (results.some((r) => r.verdict === "verified")) {
      return finishRun(db, (await getRun(db, run.id))!, "completed", "first_valid_proof", now, log);
    }
    // A bad board is isolated at board scope. It never stops the provider-level Discovery;
    // keep sampling fresh boards until one proves the reusable strategy or evidence runs out.
    return (await getRun(db, run.id))!;
  }

  // One verified posting proves the selected reusable Strategy. Promotion is immediate; further confidence is Execution health.
  if (results.some((r) => r.verdict === "verified")) {
    return finishRun(db, run, "completed", "first_valid_proof", now, log);
  }

  // One conclusive failure rejects only the Strategy being tested. The run closes, that fingerprint is recorded as failed,
  // and the next Discovery pass selects the next available Strategy. No multi-posting canary or lane park is involved.
  const bad = results.find((r) => isBadResult(r));
  if (bad) {
    return finishRun(db, run, "stopped", `rung_1_failed:${bad.postingId}:${bad.detail ?? bad.verdict}`, now, log);
  }
  // Correct negatives (404/410) prove the posting is gone, not that the Strategy is wrong. Move to fresh evidence.
  if (results.some(isCorrectNegative)) return (await getRun(db, run.id))!;
  // A transient inconclusive result is posting-scoped and already leaves the item for Heavy/Retry; try fresh evidence.
  if (results.some((r) => r.retryWait || r.verdict === "pending" || r.verdict === "throttled")) return (await getRun(db, run.id))!;
  if (unresolved) return finishRun(db, run, "stopped", "no_reusable_strategy", now, log);
  return (await getRun(db, run.id))!;
}

async function finishRun(
  db: DbDriver, run: OnboardingRun, requestedStatus: "completed" | "stopped", requestedReason: string, now: string,
  log: (event: string, metadata?: Record<string, unknown>) => void,
): Promise<OnboardingRun> {
  const lane = await getLane(db, run.provider);
  const proof = lane && lane.currentRunId === run.id ? { runId: run.id, epoch: lane.runEpoch } : undefined;
  if (!proof) {
    // Task #783: this run lost its authority (Revalidate/Delete cleared the lane's current run). Its late finish writes only its own row.
    await db.query("UPDATE lane_discovery_runs SET status = 'stopped', stop_reason = 'run_revoked', updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'", [now, now, run.id]);
    log("run.revoked", { runId: run.id, provider: run.provider, where: "finish" });
    return (await getRun(db, run.id))!;
  }
  let status = requestedStatus;
  let reason = requestedReason;
  let proven: { fingerprint: string | null } | null = null;
  if (status === "completed") {
    // The Catalog run is finalized BEFORE the promotion: the owner accepts only a finalized proof of the fingerprint it promotes.
    // A clean ladder with no reusable strategy to prove (no built-in, no active strategy, no submitted Strategy) is not an onboarding.
    const fin = proof ? await finishDiscoveryRun(db, run.provider, proof, now, "proved") : null;
    proven = fin && fin.applied && fin.proved ? { fingerprint: fin.fingerprint } : null;
    if (!proven) { status = "stopped"; reason = fin && fin.applied && fin.reason ? fin.reason : "no_reusable_strategy"; }
    else {
      // The proven submitted Strategy (if the run attempted one) becomes the active lane recipe, then the lane is promoted onto exactly that
      // fingerprint. A failed activation fails closed: the run is not completed and nothing is onboarded.
      const attemptedFp = (await db.query<{ strategy_fingerprint: string | null }>("SELECT strategy_fingerprint FROM lane_discovery_runs WHERE id = ?", [run.id]))[0]?.strategy_fingerprint;
      const sub = attemptedFp ? (await submittedStrategies(db, run.provider)).find((x) => x.fingerprint === attemptedFp) : null;
      if (sub) {
        const act = await activateLaneStrategy(db, JSON.parse(sub.specJson), now, proof);
        if (!act.ok) { status = "stopped"; reason = `strategy_activation_failed:${act.error}`; }
      }
    }
  }
  await db.query("UPDATE lane_discovery_runs SET status = ?, stop_reason = ?, updated_at = ?, finished_at = ? WHERE id = ?", [status, reason, now, now, run.id]);
  // A conclusive no-strategy settlement records the attempted Strategy once for this cycle. A later due posting may open a fresh Discovery cycle; history never becomes a scheduler gate.
  if (status === "stopped" && isConclusiveNoStrategy(reason) && proof) {
    const c = (await db.query<{ strategy_fingerprint: string | null }>("SELECT strategy_fingerprint FROM lane_discovery_runs WHERE id = ?", [run.id]))[0];
    const attempted = c?.strategy_fingerprint ? { fingerprint: c.strategy_fingerprint, kind: "recipe" as const, recipeId: null } : await baseLaneStrategy(db, run.provider);
    if (await recordStrategyAttemptFailed(db, run.provider, { ...attempted, reason, runId: run.id }, now)) log("lane.strategy_attempt_failed", { runId: run.id, provider: run.provider, reason });
  }
  if (status === "completed") {
    const promoted = await promoteOrHold(db, run.provider, { reason: "canary_ladder_clean", evidence: JSON.stringify({ runId: run.id, ladder: run.ladder }), proof, now });
    if (promoted?.lifecycle === "active") {
      const reopened = await reopenStaleUnverifiableForNewStrategy(db, run.provider, now);
      if (reopened.length > 0) log("lane.strategy_stale_reopened", { provider: run.provider, versionId: promoted.currentVersionId, postingIds: reopened });
    }
    for (const b of await listBoardEvidence(db, "canary")) {
      if (b.provider === run.provider) await setBoardEvidence(db, { provider: run.provider, board: b.board }, "onboarded", { reason: "canary_ladder_clean" });
    }
  } else if (reason.startsWith("cycle_exhausted_")) {
    log("run.cycle_exhausted", { runId: run.id, provider: run.provider, reason });
  } else if (isConclusiveNoStrategy(reason)) {
    // Strategy failure is not a lane failure. Keep the lane in Discovery so the next pass can try the next Strategy.
    log("run.strategy_failed", { runId: run.id, provider: run.provider, reason });
  } else {
    await parkLane(db, run.provider, { reason: requestedStatus === "completed" ? reason : "discovery_stopped", evidence: reason });
  }
  if (proof && requestedStatus !== "completed") await finishDiscoveryRun(db, run.provider, proof, now);
  log("run.finished", { runId: run.id, provider: run.provider, status, reason });
  return (await getRun(db, run.id))!;
}

/** Hosts (retry `provider` values) whose onboarding scope is `lane`. */
async function hostsOfLane(db: DbDriver, lane: string): Promise<string[]> {
  const hosts = await db.query<{ provider: string }>("SELECT DISTINCT provider FROM retrieval_retries");
  return hosts.map((h) => h.provider).filter((h) => onboardingScopeOf(`https://${h}/`).provider === lane);
}

/**
 * A genuinely new Strategy version invalidates only stale UNVERIFIABLE verdicts produced before that version existed.
 * Mismatch/expired are evidence about the posting itself and are never reopened here. Content/company repair has its own owner.
 */
async function reopenStaleUnverifiableForNewStrategy(db: DbDriver, lane: string, nowIso: string): Promise<number[]> {
  const current = (await db.query<{ created_at: string; proved_at: string }>(
    `SELECT v.created_at, v.proved_at FROM lane_strategy_catalog c JOIN lane_strategy_versions v ON v.id = c.current_version_id
      WHERE c.lane = ? AND c.lifecycle = 'active'`, [lane],
  ))[0];
  if (!current || current.created_at !== current.proved_at) return []; // same fingerprint reactivated: no replay loop
  const hosts = await hostsOfLane(db, lane);
  if (hosts.length === 0) return [];
  const rows = await db.query<{ posting_id: number }>(
    `SELECT rr.posting_id
       FROM retrieval_retries rr JOIN postings p ON p.id = rr.posting_id
      WHERE p.queue_state = 'pending'
        AND (rr.status = 'unverifiable' OR (rr.status = 'pending' AND rr.attempt_count > 0))
        AND COALESCE(rr.reason, '') <> 'stored_title_unusable'
        AND rr.first_attempt_at < ?
        AND (p.onboarding_hold IS NULL OR p.onboarding_hold IN ('provider_pending','provider_canary','provider_in_review'))
        AND rr.provider IN (${hosts.map(() => "?").join(",")})
      ORDER BY rr.posting_id`,
    [current.created_at, ...hosts],
  );
  return retryNow(db, rows.map((r) => r.posting_id), nowIso);
}

/** Due pending retry postings of an onboarded lane (oldest due first). */
async function dueKnownPostingIds(db: DbDriver, lane: string, nowIso: string, limit: number): Promise<number[]> {
  const hosts = await hostsOfLane(db, lane);
  if (hosts.length === 0) return [];
  const rows = await db.query<{ posting_id: number }>(
    `SELECT posting_id FROM retrieval_retries WHERE status = 'pending' AND attempt_count = 0 AND provider IN (${hosts.map(() => "?").join(",")})
        AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY COALESCE(next_retry_at, first_attempt_at), id LIMIT ?`,
    [...hosts, nowIso, limit]);
  return rows.map((r) => r.posting_id);
}

/**
 * Global Execution dequeue (Task #705 correction, ADR-0072): the due postings of a lane that already has a KNOWN strategy
 * (onboarded / lane recipe / board recipe) and no canary run in flight. Execution owns these postings: the pool claims and
 * dispatches them one by one in the global FIFO, never "the lane" as a unit. Empty when the lane must be advanced as a lane
 * (denied, canary run open, still being proven).
 */
export async function knownExecutionPostings(db: DbDriver, lane: string, nowIso: string, limit = 200): Promise<{ postingId: number; provider: string; queuedAt: string }[]> {
  if ((await readLaneDenylist(db)).includes(lane)) return [];
  if (await getRunningRun(db, lane)) return [];
  const state = await laneStateOf(db, lane);
  const known = (await routeOf(db, lane)) === "execution"; // Task #783: the router decides, so a Revalidated lane is not picked for Execution
  if (state === "blocked" && !known) return [];
  const ids = known ? await dueKnownPostingIds(db, lane, nowIso, limit) : await dueBoardRecipePostingIds(db, lane, nowIso, limit);
  if (ids.length === 0) return [];
  const rows = await db.query<{ posting_id: number; provider: string; queued: string }>(
    `SELECT posting_id, provider, COALESCE(next_retry_at, first_attempt_at) AS queued FROM retrieval_retries WHERE posting_id IN (${ids.map(() => "?").join(",")})`, ids);
  return rows.map((r) => ({ postingId: r.posting_id, provider: r.provider, queuedAt: r.queued ?? nowIso }));
}

/** Executes ONE claimed Execution posting of a known lane (no lane claim, no canary). */
export async function executePosting(deps: OrchestratorDeps, lane: string, postingId: number, capacityLimit?: number): Promise<TickOutcome> {
  const nowIso = deps.now().toISOString();
  const res = await deps.execute({ mode: "execution", capacityLimit, runId: 0, stepSeq: Math.floor(Date.parse(nowIso) / 1000), lanes: await laneHosts(deps.db, [postingId]), postingIds: [postingId] });
  // A posting whose claim was refused as paced attempted nothing: it is waiting for its slot, not executed (truthful disposition).
  return { action: "executed", lane, postingIds: [postingId], waiting: !!res && res.attempted === 0 };
}

/** True when `lane` has an active lane-level recipe (board = ''): a Known Strategy for the whole lane. */
export async function hasActiveLaneRecipe(db: DbDriver, lane: string): Promise<boolean> {
  return (await db.query("SELECT 1 FROM provider_recipes WHERE provider = ? AND board = '' AND status = 'active' LIMIT 1", [lane])).length > 0;
}

/** Due pending retries of `lane` whose BOARD has an active board recipe (known board strategy), oldest due first. */
export async function dueBoardRecipePostingIds(db: DbDriver, lane: string, nowIso: string, limit: number): Promise<number[]> {
  const boards = (await db.query<{ board: string }>("SELECT board FROM provider_recipes WHERE provider = ? AND board <> '' AND status = 'active'", [lane])).map((r) => r.board);
  if (boards.length === 0) return [];
  const hosts = await hostsOfLane(db, lane);
  if (hosts.length === 0) return [];
  const rows = await db.query<{ posting_id: number; url: string }>(
    `SELECT rr.posting_id, ps.canonical_url AS url
       FROM retrieval_retries rr
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = rr.posting_id)
      WHERE rr.status = 'pending' AND rr.attempt_count = 0 AND rr.provider IN (${hosts.map(() => "?").join(",")}) AND (rr.next_retry_at IS NULL OR rr.next_retry_at <= ?)
      ORDER BY COALESCE(rr.next_retry_at, rr.first_attempt_at), rr.id LIMIT 2000`,
    [...hosts, nowIso]);
  const known = new Set(boards);
  const out: number[] = [];
  for (const r of rows) {
    const b = onboardingScopeOf(r.url).board;
    if (b && known.has(b)) { out.push(r.posting_id); if (out.length >= limit) break; }
  }
  return out;
}

/** Known-strategy fast path (Task #684): execute an onboarded lane's due work directly; no canary per posting. */
async function executeKnownLane(deps: OrchestratorDeps, lane: string, nowIso: string): Promise<TickOutcome> {
  const ids = await dueKnownPostingIds(deps.db, lane, nowIso, FAST_PATH_BATCH);
  if (ids.length === 0) return { action: "skipped", reason: "no_due_work" };
  await deps.execute({ mode: "execution", runId: 0, stepSeq: Math.floor(Date.parse(nowIso) / 1000), lanes: await laneHosts(deps.db, ids), postingIds: ids });
  const still = (await dueKnownPostingIds(deps.db, lane, deps.now().toISOString(), ids.length)).filter((id) => ids.includes(id));
  return { action: "executed", lane, postingIds: ids, waiting: still.length > 0 && still.length === ids.length };
}

export interface OnboardingEligibilityWait { reason: "provider_rate_limit"; until: string | null }
export type OnboardingEligibilityGate = "denied" | "blocked" | "provider_rate_limit";

/**
 * Lanes with real work now (Task #684) — eligibility is DERIVED from work, not from a list: lanes with due retries, lanes
 * still to be proven (pending/canary), and reviewed lanes whose recovery cooldown elapsed; minus the deny/quarantine list.
 */
export const PROVIDER_RATE_LIMIT_BASELINE_SECONDS = ORDINARY_RETRIEVAL_BASELINE_SECONDS; // ADR-0083: same canonical baseline after a fresh 429 without Retry-After.

export async function readEligibilitySnapshot(db: DbDriver, nowIso: string = new Date().toISOString()): Promise<{ lanes: string[]; catalog: Awaited<ReturnType<typeof listLanes>>; waits: Map<string, OnboardingEligibilityWait>; gates: Map<string, OnboardingEligibilityGate> }> {
  // Read the full eligibility snapshot in bounded queries. This is a read model: never call per-lane helpers here.
  const [dueRows, catalog, denyRows, runningRows, heldRows, boardRecipes, retryPolicy] = await Promise.all([
    db.query<{ posting_id: number; provider: string; attempt_count: number; status: string; failure_class: string; reason: string | null; http_status: number | null; due: boolean; next_retry_at: string | null; last_attempt_at: string | null; retry_after_seconds: number | null; url: string | null }>(
      `SELECT rr.posting_id, rr.provider, rr.attempt_count, rr.status, rr.failure_class, rr.reason, rr.http_status, (rr.next_retry_at IS NULL OR rr.next_retry_at <= ?) AS due, rr.next_retry_at, rr.last_attempt_at, rr.retry_after_seconds, ps.canonical_url AS url
         FROM retrieval_retries rr
         LEFT JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = rr.posting_id)
        WHERE rr.status IN ('pending','throttled')`, [nowIso]),
    listLanes(db),
    readLaneDenylist(db),
    db.query<{ provider: string }>("SELECT provider FROM lane_discovery_runs WHERE status = 'running'"),
    db.query<{ url: string }>(
      `SELECT ps.canonical_url AS url FROM postings p
         JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
        WHERE p.onboarding_hold IS NOT NULL AND p.onboarding_hold NOT IN ('description_insufficient', 'company_noncanonical') AND p.queue_state = 'pending' AND ps.canonical_url IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)`),
    db.query<{ provider: string; board: string }>("SELECT provider, board FROM provider_recipes WHERE board <> '' AND status = 'active'"),
    readRetryPolicy(db),
  ]);

  const catalogOf = new Map(catalog.map((e) => [e.lane, e]));
  const deny = new Set(denyRows);
  const dueLanes = new Set<string>();
  const duePostingIds = new Set<number>();
  const provable = new Set<string>();
  // Accepted ADR-0083/0095: ONLY a fresh explicit provider throttle (HTTP 429 / rate_limited) may pause siblings.
  // The hold is derived from the current retry rows, so every worker class consumes the same provider-lane truth; ordinary
  // posting backoff remains posting-owned and never enters this map.
  const providerRateLimitWait = new Map<string, OnboardingEligibilityWait>();
  const activeBoards = new Map<string, Set<string>>();
  for (const r of boardRecipes) { let b = activeBoards.get(r.provider); if (!b) activeBoards.set(r.provider, (b = new Set())); b.add(r.board); }
  const boardDue = new Set<string>();
  for (const r of dueRows) {
    const lane = onboardingScopeOf(`https://${r.provider}/`).provider;
    const explicit429 = r.status === "throttled" && (r.http_status === 429 || r.failure_class === "rate_limited" || r.reason === "http_429");
    if (explicit429 && r.last_attempt_at) {
      const retryAfter = r.retry_after_seconds == null ? null : Math.min(r.retry_after_seconds, retryPolicy.maxIntervalMinutes * 60);
      const holdSeconds = retryAfter ?? PROVIDER_RATE_LIMIT_BASELINE_SECONDS;
      const until = new Date(Date.parse(r.last_attempt_at) + holdSeconds * 1000).toISOString();
      if (until > nowIso) {
        const cur = providerRateLimitWait.get(lane)?.until ?? null;
        if (!cur || until > cur) providerRateLimitWait.set(lane, { reason: "provider_rate_limit", until });
      }
    }
    if (!r.due) continue;
    duePostingIds.add(r.posting_id);
    dueLanes.add(lane); provable.add(lane);
    if (r.attempt_count === 0 && r.url) {
      const scope = onboardingScopeOf(r.url);
      if (scope.board && activeBoards.get(lane)?.has(scope.board)) boardDue.add(lane);
    }
  }
  for (const r of runningRows) {
    // The fresh-429 hold is canonical retry state, not a property of whichever Discovery step happens to be open.
    // A running lane with no provider hold remains provable; a held lane is gated below for every lifecycle/class.
    if (!providerRateLimitWait.has(r.provider)) provable.add(r.provider);
  }
  for (const r of heldRows) provable.add(onboardingScopeOf(r.url).provider);

  const discoveryLanes = catalog.filter((e) => e.lifecycle === 'discovery' || e.lifecycle === 'revalidating').map((e) => e.lane);
  const candidates = new Set<string>([...dueLanes, ...discoveryLanes]);
  const real: string[] = [];
  const gates = new Map<string, OnboardingEligibilityGate>();
  for (const lane of [...candidates].sort()) {
    if (deny.has(lane)) { gates.set(lane, "denied"); continue; }
    const entry = catalogOf.get(lane);
    if (entry?.lifecycle === 'blocked') { gates.set(lane, "blocked"); continue; }
    // Fresh explicit 429/Retry-After is the one provider-scoped hold shared by every worker class/lifecycle.
    if (providerRateLimitWait.has(lane)) { gates.set(lane, "provider_rate_limit"); continue; }
    if (entry?.lifecycle === 'active') { if (dueLanes.has(lane)) real.push(lane); continue; }
    // Unknown / Discovery / Revalidating: due recoverable work is runnable unless the lane is denied/blocked/throttled above.
    // Strategy-attempt history is diagnostic; it never creates a second routing gate.
    if (boardDue.has(lane) || provable.has(lane)) real.push(lane);
  }
  return { lanes: real, catalog, waits: providerRateLimitWait, gates };
}

export async function eligibleLanes(db: DbDriver, nowIso: string = new Date().toISOString()): Promise<string[]> {
  return (await readEligibilitySnapshot(db, nowIso)).lanes;
}
