// src/retrieval-retry-worker.ts — the generic, provider-aware retrieval retry worker.
// Taiga SCOPE Story #495 / Task #497, Atlas ADR-0062 (queue), ADR-0060 (ladder), ADR-0059 (guard).
//
// The ladder stops on 429 and leaves posting retry scheduling to its caller; this module is that caller. One cycle: read the policy,
// take the due records of every provider lane, run each lane concurrently, run the
// items of a lane under its own concurrency, and persist every attempt before the next one starts. Nothing is kept in memory
// between cycles: each posting's retry row is durable, so a restart resumes where it stopped.
// The module knows no provider by name; lane differences are configuration. No stealth, no CAPTCHA handling, no evasion.
import type { DbDriver } from "./db/driver.ts";
import { type LadderOutcome, type LadderRequest } from "./retrieval-ladder.ts";
import { recordLaneAttempt } from "./lane-strategy-catalog.ts";
import { readProviderRetryCapacity, recordProviderRetrySuccess, recordProviderRetryThrottle } from "./provider-retry-capacity.ts";
import { type RetryPolicy, nextIntervalSeconds, readRetryPolicy } from "./retrieval-retry-config.ts";
import { ORDINARY_RETRIEVAL_BASELINE_SECONDS } from "./retrieval-timing.ts";
import {
  type RetryRecord, getRetry, listDue, listPendingProviders, recordAttempt, resolveRetry, setCurrentMethod, yieldRetry,
} from "./retrieval-retry-store.ts";
import { getQueuedPosting } from "./posting-queue-store.ts";
import { releasePosting, onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { recordSiteRefusal } from "./site-refusal-breaker.ts";
import { fairSelect, jitteredSeconds } from "./retrieval-fairness.ts";
import { insertFacts, recordSnapshot } from "./posting-store.ts";
import { recordLivenessEvent } from "./liveness-store.ts";
import { DESCRIPTION_MIN_CHARS, hostMentionsCompany, type StoredPostingFacts } from "./posting-identity-guard.ts";
import { canonicalizeCompanyName } from "./company-store.ts";
import { ensureRevalidationRows } from "./revalidation-enrollment.ts";
import { claimProviderLease, releaseLease, renewLease, startHeartbeat } from "./execution-lease.ts";

export const RETRIEVAL_SNAPSHOT_CONTENT_TYPE = "application/vnd.scope.retrieval+json";
export const RETRIEVAL_SNAPSHOT_METHOD = "retrieval-retry";
/** Hold of a verified posting that has no substantive description; not re-registered by the lane (no retrieval loop). */
export const DESCRIPTION_INSUFFICIENT_HOLD = "description_insufficient";
/** Hold of a verified posting whose company is still a tenant slug after canonicalization; not re-registered either. */
export const COMPANY_NONCANONICAL_HOLD = "company_noncanonical";

/** The lane (provider) key of a URL: its host without `www.`. Producers use it when they register a retry. */
export function providerLaneKey(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "unknown";
  }
}

export type Decision =
  | { kind: "verified" }
  | { kind: "retry"; failureClass: string; reason: string; httpStatus: number | null; retryAfterSeconds: number | null; nextRetryAt: string }
  | { kind: "throttled"; failureClass: string; reason: string; httpStatus: number | null; retryAfterSeconds: number | null; nextRetryAt: string }
  | { kind: "terminal"; status: "unverifiable" | "mismatch" | "expired"; failureClass: string; reason: string; httpStatus: number | null; evidence: unknown };

export interface DecisionContext {
  /** Attempts made including the one being decided. */
  attemptsAfter: number;
  firstAttemptAt: string;
  now: Date;
  policy: RetryPolicy;
  /** Consecutive lane failures including this one (rate limit only). */
  laneFailuresAfter: number;
  /** The reason the record carried before this attempt (a previous HTTP 404 is what a second 404 confirms). */
  previousReason?: string | null;
  /** Source of the backoff jitter in [0,1); injected so tests are deterministic. Defaults to Math.random. */
  random?: () => number;
}

const PROVEN_EXPIRED_REASONS = new Set(["expired_redirect", "expired_text", "expired_text_explicit", "expired_valid_through"]);

const httpStatusOf = (o: LadderOutcome): number | null => {
  if (o.outcome === "rate_limited") return 429;
  const m = /^http_(\d{3})$/.exec(o.reason);
  return m ? Number(m[1]) : null;
};

/**
 * Turns one ladder outcome into what happens to the record. Pure: no clock, no I/O.
 *  - verified                         -> the record is resolved;
 *  - rate_limited                     -> posting-scoped retry, never expired/mismatch/missing;
 *  - every other failure (blocked / unavailable / unverifiable / unproven listing) -> posting retry (Retry-After if given);
 *    never parked, never exhausted (Task #892, ADR-0079). Repeated failures are counted on the lane's Strategy (recordLaneAttempt);
 *  - listing_or_expired with a proven reason -> terminal expired; mismatch -> terminal mismatch (guard evidence kept).
 */
export function decideOutcome(outcome: LadderOutcome, ctx: DecisionContext): Decision {
  const httpStatus = httpStatusOf(outcome);
  const failureClass = outcome.outcome;
  const reason = outcome.reason;
  const evidence = outcome.guard?.evidence != null || outcome.evidence ? { ...((outcome.guard?.evidence as object) ?? {}), ladder: outcome.evidence ?? null } : null;

  if (outcome.outcome === "verified" && outcome.accepted) return { kind: "verified" };
  // 429 is posting-scoped: Retry-After wins when present; otherwise bounded backoff+jitter belongs to this item only.
  // Provider-level learning adjusts concurrency in Delayed Retry, never a lane-wide cooldown.
  if (outcome.outcome === "rate_limited") {
    const rand = ctx.random ?? Math.random;
    const retryAfter = outcome.retryAfterSeconds ?? null;
    const jittered = jitteredSeconds(nextIntervalSeconds(ctx.policy, ctx.attemptsAfter, retryAfter), ctx.policy.throttleJitterPercent, rand);
    const itemSeconds = Math.min(jittered, ctx.policy.maxIntervalMinutes * 60);
    const at = (sec: number) => new Date(ctx.now.getTime() + sec * 1000).toISOString();
    const nextRetryAt = at(itemSeconds);
    return { kind: "throttled", failureClass, reason, httpStatus: 429, retryAfterSeconds: retryAfter, nextRetryAt };
  }
  if (outcome.outcome === "mismatch") return { kind: "terminal", status: "mismatch", failureClass, reason, httpStatus, evidence };
  if (outcome.outcome === "listing_or_expired") {
    if (PROVEN_EXPIRED_REASONS.has(reason)) return { kind: "terminal", status: "expired", failureClass, reason, httpStatus, evidence };
    return { kind: "retry", failureClass, reason, httpStatus, retryAfterSeconds: null, nextRetryAt: new Date(ctx.now.getTime() + ORDINARY_RETRIEVAL_BASELINE_SECONDS * 1000).toISOString() };
  }
  // HTTP 410 (Gone) proves the posting is gone at once. HTTP 404 is a statement about a URL: it becomes proven expiry
  // only after the configured number of consecutive, spaced answers; until then it is retried with the normal backoff.
  if (outcome.outcome === "unavailable" && reason === "http_410") {
    return { kind: "terminal", status: "expired", failureClass, reason, httpStatus, evidence };
  }
  if (outcome.outcome === "unavailable" && reason === "http_404" && ctx.attemptsAfter >= ctx.policy.notFoundConfirmations && ctx.previousReason === "http_404") {
    return { kind: "terminal", status: "expired", failureClass, reason: "http_404_confirmed", httpStatus, evidence };
  }

  // Everything left is a non-conclusive failure (task #892, ADR-0079): retried on the posting, never parked by lane state.
  // Retry-After may extend this posting's wait; repeated content failures affect Strategy health independently.
  const retryAfter = outcome.retryAfterSeconds ?? null;
  // `rate_limited` returned above as `throttled`; every ordinary inconclusive result returns to the canonical 15-second baseline.
  const at = (s: number) => new Date(ctx.now.getTime() + s * 1000).toISOString();
  return { kind: "retry", failureClass, reason, httpStatus, retryAfterSeconds: retryAfter, nextRetryAt: at(ORDINARY_RETRIEVAL_BASELINE_SECONDS) };
}

/**
 * One real retrieval operation, with the instant it happened (so metrics bucket it by its own time, never by when the cycle ended).
 * Lifecycle: the operation exists from the moment deps.retrieve returns (or throws); exactly ONE event is emitted for it. A classified outcome
 * only when settlement persisted it; `unclassified` when the lease was lost, settlement threw, or retrieve itself threw, so an operation that
 * really hit the provider is never absent from its provider's metrics.
 */
export interface RetrievalAttemptEvent { provider: string; outcome: "verified" | "retried" | "exhausted" | "terminal" | "unclassified"; atMs: number }

export interface RetryWorkerDeps {
  /** Queue responsibility. Execution bypasses provider pacing/concurrency; Retry owns throttle learning. */
  mode?: "execution" | "discovery" | "retry" | "heavy";
  /** Global worker capacity available to this scoped Retry run. */
  capacityLimit?: number;
  /** Observability hook, one call per settled attempt. Must never affect retrieval: its errors are swallowed. */
  onAttempt?(event: RetrievalAttemptEvent): void;
  db: DbDriver;
  /** Provider lanes this cycle may serve. Absent = every lane (the scheduler); a provider-scoped manual run sets it (Task #607). */
  providers?: string[];
  /** Optional per-lane cap for a scoped execution, below the policy batch size. */
  maxItemsPerLane?: number;
  /** Restricts the cycle to these postings (sampling a provider by board, Task #607). Absent = every due record of the lane. */
  postingIds?: number[];
  now(): Date;
  /** Jitter source in [0,1) for throttled backoff; tests inject a fixed one. Defaults to Math.random. */
  random?: () => number;
  /** Task #704: identity of this worker on posting leases; generated per cycle when absent. Settles are fenced by it. */
  leaseOwner?: string;
  /** Optional posting-level wait hook for a persisted future resume time. Absent = do not wait (tests/fake clocks). */
  waitUntil?(iso: string): Promise<void>;
  /** Pool workers never sleep on shared lane state; a future posting is not dequeued until its own next-at is due. */
  noWait?: boolean;
  /** The ladder, bound to its executors, pacer and policy by the caller. Reads no configuration itself. */
  retrieve(request: LadderRequest): Promise<LadderOutcome>;
  log(level: "INFO" | "WARN" | "ERROR", event: string, metadata?: Record<string, unknown>): void;
  /** What happens to a posting whose retrieval was verified. Defaults to {@link persistVerifiedRetrieval}. */
  onVerified?(db: DbDriver, posting: { postingId: number; url: string }, outcome: LadderOutcome, now: string): Promise<void>;
  /** Called after a terminal or exhausted decision was persisted (Task #498 plugs the outcome policies here). */
  onSettled?(db: DbDriver, record: RetryRecord, decision: Decision, policy: RetryPolicy): Promise<void>;
  /**
   * Task #786 / Issue #821: called after a request was actually ATTEMPTED and its result persisted (verified, throttled, retry, exhausted or
   * terminal), never for a paced yield (no request was made). The Re-evaluation Cases settle here instead of on a GET. A failure is the hook's to contain.
   */
  onAttemptCompleted?(db: DbDriver, postingId: number, now: string): Promise<void>;
  /**
   * Asked before every item and every lane. True means this process works under rules that are no longer the ones in force:
   * it starts nothing more and returns, and the next cycle begins under the current rules (a rules change re-evaluates everyone,
   * so finishing the old cycle would only produce verdicts that are about to be redone).
   */
  shouldStop?(): Promise<boolean>;
}

export interface LaneSummary {
  provider: string;
  due: number;
  attempted: number;
  verified: number;
  retried: number;
  exhausted: number;
  terminal: number;
}

export interface CycleSummary {
  startedAt: string;
  lanes: LaneSummary[];
  attempted: number;
  verified: number;
}

/**
 * The default continuation of a verified retrieval: the page is kept as a snapshot of the posting's oldest source, its
 * structured description and company become a facts row, and the posting is marked live. Identity, URL and queue state are untouched;
 * ranking and enrichment pick the new facts up on their own schedule.
 */
export async function persistVerifiedRetrieval(db: DbDriver, posting: { postingId: number; url: string }, outcome: LadderOutcome, now: string): Promise<void> {
  const page = outcome.page;
  await db.transaction(async (tx) => {
    const sources = await tx.query<{ id: number }>("SELECT id FROM posting_sources WHERE posting_id = ? ORDER BY id LIMIT 1", [posting.postingId]);
    const snapshotId = sources[0]
      ? await recordSnapshot(tx, {
          postingSourceId: sources[0].id, contentType: RETRIEVAL_SNAPSHOT_CONTENT_TYPE, sourceMethod: `${RETRIEVAL_SNAPSHOT_METHOD}:${outcome.stage ?? "unknown"}`,
          captureStatus: "success",
          payload: JSON.stringify({ retrievalUrl: outcome.retrievalUrl, stage: outcome.stage, evidence: outcome.guard?.evidence ?? null, page: page ?? null, at: now }),
        })
      : null;
    // The description is the job's own text from a structured source (JSON-LD or LinkedIn's markup). A `body-text` page is
    // the whole visible page (menu, login form...), which is not a description: nothing is written for it.
    // A page without structured data may still have a recognisable description section (structured text, never the chrome).
    const structuredDescription = page && page.descriptionSource && page.descriptionSource !== "body-text" ? page.description ?? null : null;
    const description: string | null = structuredDescription || page?.section || null;
    if (page && (description || page.company || page.location)) {
      // Issue #871: readers take the LATEST facts row, so this row must not hide a title/location that is already known. Known values are
      // carried forward from the previous latest row (never invented) and the row says so; only an unknown location is taken
      // from the page's own JSON-LD `jobLocation`.
      // extra_json.carriedForward names the fields and the source fact, and they are not attributed to this snapshot.
      const prior = (await tx.query<{ id: number; title: string | null; location: string | null }>("SELECT id, title, location FROM posting_facts WHERE posting_id = ? ORDER BY id DESC LIMIT 1", [posting.postingId]))[0];
      const carried: string[] = [];
      if (prior?.title) carried.push("title");
      if (prior?.location) carried.push("location");
      await insertFacts(tx, {
        postingId: posting.postingId, snapshotId, companyName: page.company ?? null, description, extractionMethod: "heuristic",
        title: prior?.title ?? null, location: prior?.location ?? page.location ?? null,
        ...(carried.length ? { extraJson: { carriedForward: { fields: carried, fromFactId: prior!.id } } } : {}),
      });
    }
  });
  // Only a guard-verified outcome reaches here: its structured page may replace a slug company name (Task #662).
  if (page?.postedAt) await db.query("UPDATE postings SET posted_at = ? WHERE id = ? AND posted_at IS NULL", [page.postedAt, posting.postingId]);
  await canonicalizeCompanyName(db, posting, page ? { company: page.company ?? null, structured: Boolean(page.structured), text: [page.description, page.section, page.text].filter(Boolean).join("\n") } : null, hostMentionsCompany);
  // recordLivenessEvent opens its own transaction (events + current-state cache), and transactions do not nest.
  await recordLivenessEvent(db, { postingId: posting.postingId, result: "active", code: "retrieval_verified", reason: outcome.reason, evidence: outcome.evidence ?? null });
  // Story #611: promotion. A posting held by the onboarding gate becomes eligible only here, after the ladder and the
  // identity guard verified it (this branch is reached only for a verified outcome).
  // Inbox audit 2026-10-14: verified identity/liveness is not enough to be eligible when the posting has no substantive
  // description (teaser or none). It stays held with its own reason, which the lane does not re-register in a loop.
  const best = (await db.query<{ n: number | null }>("SELECT MAX(LENGTH(TRIM(description))) AS n FROM posting_facts WHERE posting_id = ? AND description IS NOT NULL", [posting.postingId]))[0]?.n ?? 0;
  // Same for the company: a tenant slug is not a display name (PO 2026-10-14, Issue #667). Canonicalization ran above.
  const co = (await db.query<{ name: string | null }>("SELECT c.name FROM postings p LEFT JOIN companies c ON c.id = p.company_id WHERE p.id = ?", [posting.postingId]))[0]?.name ?? null;
  const slugCompany = co !== null && /^[a-z0-9._-]+$/.test(co) && hostMentionsCompany(posting.url, co);
  if (best < DESCRIPTION_MIN_CHARS) await db.exec("UPDATE postings SET onboarding_hold = ? WHERE id = ? AND queue_state = 'pending' AND onboarding_hold IS NOT NULL", [DESCRIPTION_INSUFFICIENT_HOLD, posting.postingId]);
  else if (slugCompany) await db.exec("UPDATE postings SET onboarding_hold = ? WHERE id = ? AND queue_state = 'pending' AND onboarding_hold IS NOT NULL", [COMPANY_NONCANONICAL_HOLD, posting.postingId]);
  else await releasePosting(db, posting.postingId);
  // Task #665: the posting just became eligible; its periodic revalidation is persisted now, not at the next cycle.
  await ensureRevalidationRows(db, now, (await readRetryPolicy(db)).revalidationIntervalHours);
}

/**
 * One physical connection is shared by every lane (ADR-0031), and a transaction cannot nest: the lanes retrieve in parallel,
 * but the writes that follow a retrieval are serialized through this in-process mutex.
 */
function createMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

type Serialize = ReturnType<typeof createMutex>;

/** Runs one cycle over every provider lane that has pending records. Never throws for a single item's failure. */
export async function runRetryCycle(input: RetryWorkerDeps): Promise<CycleSummary> {
  const leaseOwner = input.leaseOwner ?? `retry-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const deps: RetryWorkerDeps = {
    mode: "retry", ...input, leaseOwner,
    log: (level, event, metadata) => input.log(level, event, { leaseOwner, ...(metadata ?? {}) }),
  };
  const policy = await readRetryPolicy(deps.db);
  const startedAt = deps.now().toISOString();
  const only = deps.providers ? new Set(deps.providers) : null;
  const lanes = (await listPendingProviders(deps.db, deps.mode === "heavy")).filter((l) => !only || only.has(l.provider));
  deps.log("INFO", "retry.cycle.started", { lanes: lanes.map((l) => ({ provider: l.provider, pending: l.pending })) });
  const serialize = createMutex();
  // The backlog spans hundreds of hosts: lanes are served through a bounded pool in least-recently-served order, and the
  // cycle stops starting lanes when its time budget is spent (the next cycle continues with the lanes not yet served).
  const budgetEndsAt = deps.now().getTime() + policy.cycleBudgetMinutes * 60_000;
  const summaries: LaneSummary[] = [];
  let nextLane = 0;
  const pool = async () => {
    while (nextLane < lanes.length) {
      if (summaries.length > 0 && deps.now().getTime() >= budgetEndsAt) return;
      if (deps.shouldStop && (await deps.shouldStop())) return;
      const lane = lanes[nextLane++];
      summaries.push(await runLane(deps, policy, lane.provider, serialize));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(policy.maxParallelLanes, lanes.length)) }, pool));
  const out: CycleSummary = {
    startedAt, lanes: summaries,
    attempted: summaries.reduce((n, l) => n + l.attempted, 0),
    verified: summaries.reduce((n, l) => n + l.verified, 0),
  };
  deps.log("INFO", "retry.cycle.finished", { attempted: out.attempted, verified: out.verified, lanes: summaries.map((l) => ({ provider: l.provider, attempted: l.attempted })) });
  return out;
}

/** posting id -> board key (the board slug of a multi-tenant ATS URL, else ""): the unit of fairness inside a lane. */
async function boardsOf(db: DbDriver, postingIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (postingIds.length === 0) return out;
  const rows = await db.query<{ posting_id: number; url: string | null }>(
    `SELECT s.posting_id, s.canonical_url AS url FROM posting_sources s
      WHERE s.posting_id IN (${postingIds.join(",")}) AND s.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = s.posting_id)`,
  );
  for (const r of rows) out.set(r.posting_id, r.url ? onboardingScopeOf(r.url).board ?? "" : "");
  return out;
}

async function runLane(deps: RetryWorkerDeps, policy: RetryPolicy, provider: string, serialize: Serialize): Promise<LaneSummary> {
  const summary: LaneSummary = { provider, due: 0, attempted: 0, verified: 0, retried: 0, exhausted: 0, terminal: 0 };
  const fastExecution = deps.mode === "execution";
  const heavy = deps.mode === "heavy";
  const delayedRetry = deps.mode === "retry";
  const fastDiscovery = deps.mode === "discovery";
  const adaptive = await readProviderRetryCapacity(deps.db, provider, deps.capacityLimit ?? 1, deps.now().toISOString());
  const concurrency = adaptive.probeConcurrency;
  // All onboarding queues are posting-timed; provider capacity is the one shared admission gate below class ceilings.
  const batch = deps.maxItemsPerLane ? Math.min(policy.batchSize, deps.maxItemsPerLane) : policy.batchSize;
  // Fairness: look at a window of ready records and take them round-robin across boards, so one board with many ready
  // items cannot occupy the whole batch while other boards of the lane wait.
  const window = await listDue(deps.db, { now: deps.now().toISOString(), provider, limit: batch * policy.fairWindowFactor, postingIds: deps.postingIds, includeExhausted: heavy });
  const boardOf = await boardsOf(deps.db, window.map((r) => r.postingId));
  const due = fastExecution ? window.slice(0, batch) : fairSelect(window, batch, policy.boardRunCap, (r) => boardOf.get(r.postingId) ?? "");
  summary.due = due.length;
  let next = 0;
  let stopped = false;
  const runner = async () => {
    while (!stopped) {
      // `shouldStop` is async. Claim the index only AFTER it resolves, then bounds-check that claim:
      // another runner may have drained the tail while this runner was awaiting cancellation.
      if (deps.shouldStop && (await deps.shouldStop())) return;
      const index = next++;
      if (index >= due.length) return;
      const item = due[index]!;
      try {
        const rateLimited = await processItem(deps, policy, item, summary, serialize, concurrency);
        if (rateLimited) stopped = true;
      } catch (e) {
        deps.log("ERROR", "retry.item.error", { postingId: item.postingId, provider, error: (e as Error).message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, (fastExecution || fastDiscovery || heavy) ? due.length : concurrency) }, runner));
  return summary;
}

/** Returns true when the lane must stop for this cycle (it was rate limited). */
async function processItem(deps: RetryWorkerDeps, policy: RetryPolicy, item: RetryRecord, summary: LaneSummary, serialize: Serialize, attemptedConcurrency: number): Promise<boolean> {
  const current = await getRetry(deps.db, item.postingId);
  if (!current || (current.status !== "pending" && current.status !== "throttled")) return false;
  // Task #704: the claim unit is the posting. One lease, the provider concurrency check and the posting lease are taken
  // together in the shared DB, so no other worker or process can exceed the lane's concurrency or spacing.
  const owner = deps.leaseOwner!;
  const claim = await claimProviderLease(deps.db, {
    postingId: item.postingId, provider: item.provider, owner, now: deps.now().toISOString(),
    concurrency: attemptedConcurrency,
  });
  if (!claim.claimed) {
    deps.log("INFO", "retry.item.lease_unavailable", { postingId: item.postingId, provider: item.provider, reason: claim.reason, retryAt: claim.retryAt });
    // Another worker holds this posting: go on. The lane is saturated or held by Retry-After: stop the lane for this cycle.
    return claim.reason === "provider_concurrency" || claim.reason === "retry_after";
  }
  const stopHeartbeat = startHeartbeat(deps.db, item.postingId, owner, () => deps.now().toISOString());
  try {
    if (deps.waitUntil && Date.parse(claim.startAt) > deps.now().getTime()) await deps.waitUntil(claim.startAt);
    const posting = await getQueuedPosting(deps.db, item.postingId);
    const nowIso = deps.now().toISOString();
    if (!posting || !posting.url) {
      await recordAttempt(deps.db, item.postingId, { status: "unverifiable", failureClass: "unverifiable", reason: "posting_url_missing", now: nowIso, leaseOwner: owner });
      summary.terminal++;
      return false;
    }
    const facts: StoredPostingFacts = { url: posting.url, title: posting.title, company: posting.company || null };
    const life = { emitted: false, atMs: 0 };
    const report = (outcome: RetrievalAttemptEvent["outcome"]): void => {
      if (life.emitted) return;
      life.emitted = true;
      try { deps.onAttempt?.({ provider: item.provider, outcome, atMs: life.atMs }); } catch { /* observability only */ }
    };
    let outcome: LadderOutcome;
    try {
      const resume = (current.evidence as { resume?: LadderRequest["resume"] } | null)?.resume;
      outcome = await deps.retrieve({ posting: facts, ...(resume ? { resume } : {}), onStage: async (s) => { await setCurrentMethod(deps.db, item.postingId, s, deps.now().toISOString(), owner); deps.log("INFO", "retry.item.stage", { postingId: item.postingId, provider: item.provider, stage: s, leaseOwner: owner }); } });
    } catch (e) {
      life.atMs = deps.now().getTime();
      report("unclassified"); // the executor was invoked: the operation may have reached the provider
      throw e;
    }
    life.atMs = deps.now().getTime(); // the operation's own time, whatever happens to its settlement
    if (outcome.paced) {
      // Task #776: the ladder stopped BEFORE a stage because the host spacing had not elapsed. No request was made for it, so this is
      // not an attempt: persist the exact next stage on this posting, release the lease and let the worker continue.
      life.emitted = true;
      const until = new Date(outcome.paced.untilMs).toISOString();
      // Posting-owned yield: only this item is rescheduled. No shared lane hold is created.
      const nowIso = deps.now().toISOString();
      const yielded = await yieldRetry(deps.db, item.postingId, { nextRetryAt: until, resume: outcome.paced!.resume, now: nowIso, leaseOwner: owner });
      if (!yielded) { deps.log("WARN", "retry.item.lease_lost", { postingId: item.postingId, provider: item.provider, owner, where: "paced_yield" }); return false; }
      deps.log("INFO", "retry.item.paced_yield", { postingId: item.postingId, provider: item.provider, nextStage: outcome.paced.resume.stage, until });
      return true;
    }
    try {
      return await serialize(() => settleItem(deps, policy, item, current, posting.url!, outcome, summary, report, attemptedConcurrency));
    } finally {
      report("unclassified"); // lease lost or settlement threw before a classified outcome was emitted
    }
  } finally {
    stopHeartbeat();
    // A settled item already cleared its lease; an abandoned one (error, lost lease) is released for the next worker.
    await releaseLease(deps.db, item.postingId, owner);
  }
}

async function settleItem(deps: RetryWorkerDeps, policy: RetryPolicy, item: RetryRecord, current: RetryRecord, url: string, outcome: LadderOutcome, summary: LaneSummary, emit: (o: RetrievalAttemptEvent["outcome"]) => void, attemptedConcurrency: number): Promise<boolean> {
  // Fence BEFORE any effect (provider-capacity learning, verification persistence, retry settlement): the lease is renewed in one CAS, which
  // fails for a worker whose lease expired (and may have been taken over). A live worker keeps the lease through the whole
  // settle (heartbeat), so nothing here can be written by a stale worker; the final CAS writes below stay fenced as well.
  if (deps.leaseOwner && !(await renewLease(deps.db, item.postingId, deps.leaseOwner, deps.now().toISOString()))) {
    deps.log("WARN", "retry.item.lease_lost", { postingId: item.postingId, provider: item.provider, owner: deps.leaseOwner });
    return false;
  }
  summary.attempted++;
  const now = deps.now();
  const at = now.toISOString();
  const decision = decideOutcome(outcome, {
    attemptsAfter: current.attemptCount + 1, firstAttemptAt: current.firstAttemptAt, now, policy,
    laneFailuresAfter: 1, previousReason: current.reason, random: deps.random,
  });

  // Provider capacity is shared across all worker classes; only canonical throttle evidence reduces it and verified work may probe upward.
  if (outcome.outcome === "rate_limited") {
    await recordProviderRetryThrottle(deps.db, item.provider, attemptedConcurrency, deps.capacityLimit ?? 1, at);
  } else if (decision.kind === "verified") {
    await recordProviderRetrySuccess(deps.db, item.provider, attemptedConcurrency, deps.capacityLimit ?? 1, at);
  }

  if (decision.kind === "verified") {
    await (deps.onVerified ?? persistVerifiedRetrieval)(deps.db, { postingId: item.postingId, url }, outcome, at);
    await resolveRetry(deps.db, item.postingId, deps.leaseOwner);
    await recordLaneAttempt(deps.db, item.provider, "success", at);
    summary.verified++;
    emit("verified");
    await deps.onAttemptCompleted?.(deps.db, item.postingId, at);
    deps.log("INFO", "retry.item.verified", { postingId: item.postingId, provider: item.provider, stage: outcome.stage, attempts: current.attemptCount + 1 });
    return false;
  }

  const gotResponse = outcome.outcome !== "rate_limited" && !(outcome.outcome === "unavailable" && (outcome.reason === "request_failed" || outcome.reason === "no_stage_ran"));

  if (decision.kind === "throttled") {
    await recordAttempt(deps.db, item.postingId, {
      status: "throttled", failureClass: decision.failureClass, reason: decision.reason, httpStatus: decision.httpStatus,
      retryAfterSeconds: decision.retryAfterSeconds, nextRetryAt: decision.nextRetryAt, now: at, leaseOwner: deps.leaseOwner,
    });
    summary.retried++;
    emit("retried");
    await deps.onAttemptCompleted?.(deps.db, item.postingId, at);
    deps.log("WARN", "retry.item.throttled", { postingId: item.postingId, provider: item.provider, failureClass: decision.failureClass, reason: decision.reason, httpStatus: decision.httpStatus, retryAfterSeconds: decision.retryAfterSeconds, attempts: current.attemptCount + 1, nextRetryAt: decision.nextRetryAt });
    return deps.mode !== "execution";
  }

  if (decision.kind === "retry") {
    const ageMs = now.getTime() - Date.parse(current.firstAttemptAt);
    const exhausted = deps.mode === "discovery" || current.attemptCount + 1 >= policy.maxAttempts || ageMs >= policy.horizonHours * 3_600_000;
    if (deps.mode === "heavy") {
      const prior = (await deps.db.query<{ hold: string | null; verified: boolean }>(
        `SELECT p.onboarding_hold AS hold,
                EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code = 'retrieval_verified') AS verified
           FROM postings p WHERE p.id = ?`, [item.postingId],
      ))[0];
      const repairOfVerified = prior?.verified && (prior.hold === DESCRIPTION_INSUFFICIENT_HOLD || prior.hold === COMPANY_NONCANONICAL_HOLD);
      if (repairOfVerified) {
        // Heavy is repairing metadata/content, not re-proving liveness. A transient repair failure cannot revoke a prior verified fact.
        // Remove this repair attempt; the content-repair owner may schedule another bounded attempt while the hold remains.
        await resolveRetry(deps.db, item.postingId, deps.leaseOwner);
        summary.retried++;
        emit("retried");
        deps.log("WARN", "heavy.item.repair_deferred", { postingId: item.postingId, provider: item.provider, hold: prior.hold, reason: decision.reason });
        await deps.onAttemptCompleted?.(deps.db, item.postingId, at);
        return false;
      }
      await recordAttempt(deps.db, item.postingId, {
        status: "unverifiable", failureClass: decision.failureClass, reason: decision.reason, httpStatus: decision.httpStatus,
        retryExhausted: true, now: at, leaseOwner: deps.leaseOwner,
      });
      if (outcome.outcome === "blocked" && (await recordSiteRefusal(deps.db, item.provider, at))) deps.log("WARN", "retry.site.refuses_access", { provider: item.provider });
      summary.terminal++;
      emit("terminal");
      deps.log("WARN", "heavy.item.unresolved", { postingId: item.postingId, provider: item.provider, reason: decision.reason });
      await deps.onAttemptCompleted?.(deps.db, item.postingId, at);
      return false;
    }
    await recordAttempt(deps.db, item.postingId, {
      status: "pending", failureClass: decision.failureClass, reason: decision.reason, httpStatus: decision.httpStatus,
      retryAfterSeconds: decision.retryAfterSeconds, nextRetryAt: decision.nextRetryAt, retryExhausted: exhausted,
      now: at, leaseOwner: deps.leaseOwner,
    });
    if (outcome.outcome === "blocked" && (await recordSiteRefusal(deps.db, item.provider, at))) deps.log("WARN", "retry.site.refuses_access", { provider: item.provider });
    if (exhausted) {
      summary.exhausted++;
      emit("exhausted");
      deps.log("WARN", "retry.item.exhausted", { postingId: item.postingId, provider: item.provider, attempts: current.attemptCount + 1 });
    } else {
      summary.retried++;
      emit("retried");
    }
    // Strategy health is independent of retry scheduling; repeated content failures may invalidate the strategy.
    if (await recordLaneAttempt(deps.db, item.provider, "failure", at)) deps.log("WARN", "retry.lane.strategy_invalidated", { provider: item.provider });
    deps.log("INFO", "retry.item.retry", { postingId: item.postingId, provider: item.provider, failureClass: decision.failureClass, nextRetryAt: decision.nextRetryAt, exhausted });
    await deps.onAttemptCompleted?.(deps.db, item.postingId, at);
    return false;
  }

  {
    await recordAttempt(deps.db, item.postingId, {
      status: decision.status, failureClass: decision.failureClass, reason: decision.reason, httpStatus: decision.httpStatus, evidence: decision.evidence, now: at, leaseOwner: deps.leaseOwner,
    });
    summary.terminal++;
    emit("terminal");
    deps.log("INFO", "retry.item.terminal", { postingId: item.postingId, provider: item.provider, status: decision.status, reason: decision.reason });
  }
  const settled = await getRetry(deps.db, item.postingId);
  if (settled && deps.onSettled) await deps.onSettled(deps.db, settled, decision, policy);
  await deps.onAttemptCompleted?.(deps.db, item.postingId, at);
  return false;
}
