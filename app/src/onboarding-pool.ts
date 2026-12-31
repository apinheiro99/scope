// src/onboarding-pool.ts — specialized onboarding worker classes with persisted claims.
// Every worker belongs to one class and serves it first; when its own queue has nothing it can start, it helps the queues listed in
// CLASS_SERVICE_ORDER. Hosts are bounded separately (HostSlots), so one slow or saturated host never idles a worker.
// Posting timing is owned by each queue item; the lane Catalog owns only routing/trust.
//
// Claim: one atomic INSERT .. ON CONFLICT DO UPDATE .. WHERE expires_at <= now. It is persisted, so it survives a restart, and a
// claim past its expiry (a crashed worker) is taken over by the next dispatcher. The claim statement is its own autocommit write:
// network I/O (the step's retrieval) never runs inside a PostgreSQL transaction.
// Slot return: a queue item that is not due or whose step yields gives its slot back immediately; another Ready item may use it.
import { MetricsCollector } from "./onboarding-metrics-collector.ts";
import { readOnboardingObservabilitySettings } from "../lib/onboarding-observability-settings.ts";
import { evaluateAlertsIfNew } from "./onboarding-alerts.ts";
import type { IdleReason } from "./onboarding-metrics-contract.ts";
import type { DbDriver } from "./db/driver.ts";
import { pendingByLane, readReadiness } from "./onboarding-readiness.ts";
import { advanceLane, executePosting, knownExecutionPostings, type OrchestratorDeps, type TickOutcome } from "./onboarding-orchestrator.ts";
import { compareExecutionOrder } from "./execution-order.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { pickOrder, type Group } from "./onboarding-strategy.ts";
import { readInFlightItems } from "./runtime-control/store.ts";
import { CLASS_SERVICE_ORDER, MAINTENANCE_WORKER_CLASS, ONBOARDING_WORKER_CLASSES, readOnboardingWorkerMaxima, type OnboardingWorkerClass } from "./onboarding-worker-policy.ts";
import { HostSlots, hostConcurrencyCeiling } from "./onboarding-host-slots.ts";
import { settleRefusedPostings } from "./site-refusal-breaker.ts";
import { claimLane, listClaims, readClaimPolicy, releaseLane, releaseOwnClaims } from "./onboarding-claims.ts";
import { laneGroup } from "./onboarding-lane-read.ts";
import { MAINTENANCE_LANES, maintenanceDue, type MaintenanceLane, type MaintenanceRunners } from "./onboarding-maintenance.ts";

/** Runtime Control module key of the onboarding pool and the work-item prefix of its bounded dispatch phase (Task #896). */
export const ONBOARDING_RC_MODULE = "onboarding";
export const DISPATCH_PREFIX = "dispatch:";

/**
 * Lane dispatch order = the shared posting `pickOrder` (the same deterministic/aging rule as the queue read model), applied to
 * each lane's HEAD posting (its oldest due retry): oldest queuedAt first, then lane, then posting id. Lanes with no due retry
 * (held / recovery work) rank by `nowIso` (youngest), so aging work is never starved by them.
 */
export async function orderLanesByPick(db: DbDriver, lanes: string[], groups: Map<string, Group>, nowIso: string): Promise<string[]> {
  const head = new Map<string, { postingId: number; queuedAt: string }>();
  const rows = await db.query<{ provider: string; posting_id: number; queued: string }>(
    `SELECT provider, posting_id, COALESCE(next_retry_at, first_attempt_at) AS queued FROM retrieval_retries
      WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY queued, posting_id`, [nowIso]);
  for (const r of rows) {
    const lane = onboardingScopeOf(`https://${r.provider}/`).provider;
    const cur = head.get(lane);
    const q = r.queued ?? nowIso;
    if (!cur || q < cur.queuedAt || (q === cur.queuedAt && r.posting_id < cur.postingId)) head.set(lane, { postingId: r.posting_id, queuedAt: q });
  }
  const items = lanes.map((lane) => ({
    lane, postingId: head.get(lane)?.postingId ?? Number.MAX_SAFE_INTEGER, group: groups.get(lane) ?? ("discovery" as Group),
    stage: "V2" as const, queuedAt: head.get(lane)?.queuedAt ?? nowIso, nextEligibleAt: null,
  }));
  const ordered = pickOrder(items, { now: nowIso }).map((i) => i.lane);
  return ordered;
}

/** Posting-level next-at is the only timing gate; lane-wide timing holds do not exist. */
const REFILL_WAIT_MS = 250;
/** A busy pool re-reads the database for newly due work at most this often; an idle worker re-reads every REFILL_WAIT_MS. */
const BUSY_REFRESH_MS = 2000;
/** How long a posting whose lease was refused waits before it is offered again. */
const LEASE_REFUSED_HOLD_MS = 1000;
export const PACED_FALLBACK_HOLD_MS = 30_000;
export type LaneDisposition = "not_due" | "executed" | "stepped" | "finished" | "yielded_cooldown" | "yielded_waiting" | "skipped" | "claimed_elsewhere" | "admission_locked" | "error";
export interface PoolLaneResult { lane: string; disposition: LaneDisposition; detail?: string; outcome?: TickOutcome }
export interface PoolPassResult { capacity: number; lanes: PoolLaneResult[]; maxConcurrent: number }

/**
 * One dispatcher pass over the four specialized worker classes. Each class is bounded by its own configured maximum.
 * The pool is the single owner of retrieval execution (Task #837): there is no other scheduler to defer to.
 */
export async function runPoolPass(
  deps: OrchestratorDeps,
  opts: { workerPrefix?: string; maintenance?: MaintenanceRunners; /** Supervisor cancellation: once true no new lane is dequeued; only items already in flight finish. */ shouldStop?: () => boolean; /** Interval of trace.interval.summary while a pass runs (default 1 h). */ summaryIntervalMs?: number , /** Runtime control (ADR-0075 RC-1): the shared admission folded into every lane claim. `predicate` returns null when admission is locked without needing the DB (fence); `isLocked` labels a refused claim. */ admission?: { predicate: (nowIso: string) => { sql: string; params: (string | number)[] } | null; isLocked: () => Promise<boolean> }; /** Runtime control: in-flight accounting, called when an item is dequeued and when it is released. */ work?: { begin: (key: string) => void; end: (key: string) => void } },
): Promise<PoolPassResult> {
  const { db } = deps;
  // Dispatching exists only after a worker actually dequeues an item and until that item settles its claim attempt.
  // Reported through the EXISTING Runtime Control work model (no new state owner); idempotent per worker.
  const dispatching = new Set<string>();
  const beginDispatch = (workerId: string): void => { if (!dispatching.has(workerId)) { dispatching.add(workerId); opts.work?.begin(`${DISPATCH_PREFIX}${workerId}`); } };
  const endDispatch = (workerId: string): void => { if (dispatching.delete(workerId)) opts.work?.end(`${DISPATCH_PREFIX}${workerId}`); };
  /** Lane claim through the shared admission when runtime control is wired in; plain claim otherwise. */
  const claim = async (provider: string, workerId: string, nowIso: string, ttl: number): Promise<"claimed" | "claimed_elsewhere" | "admission_locked"> => {
    try {
      if (!opts.admission) return (await claimLane(db, provider, workerId, nowIso, ttl)) ? "claimed" : "claimed_elsewhere";
      const predicate = opts.admission.predicate(nowIso);
      if (!predicate) return "admission_locked";
      if (await claimLane(db, provider, workerId, nowIso, ttl, predicate)) return "claimed";
      return (await opts.admission.isLocked()) ? "admission_locked" : "claimed_elsewhere";
    } finally { endDispatch(workerId); } // the dequeued item now holds a claim (counted as its group) or was refused
  };
  // A refill that started while work was still claimed skipped it: no worker leaves until a refill has seen the latest release.
  let releases = 0;
  let releasesRefilled = 0;
  /** A failed release must never reject its worker (that would end the pass while other workers still run): retried once, the end-of-pass backstop covers the rest. */
  const release = async (lane: string, workerId: string): Promise<void> => {
    releases++;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await releaseLane(db, lane, workerId); return; } catch (e) { if (attempt === 1) deps.log?.("onboarding.lane_release_failed", { lane, worker: workerId, error: e instanceof Error ? e.message : String(e) }); }
    }
  };
  const claimPolicy = await readClaimPolicy(db);
  const workerMaxima = await readOnboardingWorkerMaxima(db);
  const size = ONBOARDING_WORKER_CLASSES.reduce((n, kind) => n + workerMaxima[kind], 0);
  // Task #684: eligibility is derived from real work (deny/quarantine only).
  const readyLanesNow = async (nowIso: string): Promise<string[]> => [...(await readReadiness(db, nowIso)).eligible].sort();
  await settleRefusedPostings(db, deps.now().toISOString());
  const workLanes = await readyLanesNow(deps.now().toISOString());
  const groups = new Map<string, Group>();
  for (const l of workLanes) groups.set(l, await laneGroup(db, l, deps.now().toISOString()));
  // Operational trace (Task #711, PO directive 2026-10-15): decisions and state changes of this pass as correlated JSONL through the
  // existing redacting logger (deps.log). IDs, groups, reasons and counts only; never payloads. DB state stays canonical.
  const passId = `${opts.workerPrefix ?? `pool-${process.pid}`}-p${Date.now().toString(36)}`;
  const trace = (event: string, meta: Record<string, unknown> = {}): void => { try { deps.log?.(`trace.${event}`, { passId, ...meta }); } catch { /* tracing never affects scheduling */ } };
  const startedAt = new Map<string, number>();
  // Interval aggregates (PO audit): slot occupancy by group, idle by reason, dispositions, pacing yields. Emitted every
  // summaryIntervalMs while a pass runs (a pass lasts hours) and at pass end; counters reset after each emission.
  const newStats = () => ({
    since: Date.now(), dequeued: { execution: 0, discovery: 0, heavy: 0, retry: 0, maintenance: 0 }, busyMs: { execution: 0, discovery: 0, heavy: 0, retry: 0, maintenance: 0 },
    idleMs: {} as Record<string, number>, dispositions: {} as Record<string, number>, pacedYields: 0, execRefreshed: 0, executedPostings: 0, errors: 0,
  });
  let stats = newStats();
  const itemQueueClass = new Map<string, OnboardingWorkerClass>();
  const kindOf = (key: string): "execution" | "discovery" | "heavy" | "retry" | "maintenance" =>
    key.startsWith("maintenance:") ? "maintenance" : itemQueueClass.get(key) ?? (groups.get(key) === "execution" ? "execution" : "discovery");
  /** Execution postings dequeued individually (key -> posting). Execution owns postings; lanes are only for Discovery/proving. */
  /** Posting-level waits yielded in this pass: not re-offered until their persisted next-at opens. */
  /** key -> epoch ms until which a yielded posting is not re-offered. */
  const yieldedPaced = new Map<string, number>();
  const holdPaced = (key: string, untilIso: string | null): void => {
    const t = untilIso ? Date.parse(untilIso) : NaN;
    const nowMs = deps.now().getTime();
    yieldedPaced.set(key, Math.max(nowMs + 1000, Number.isFinite(t) ? t : nowMs + PACED_FALLBACK_HOLD_MS));
  };
  const pacedHeld = (key: string): boolean => {
    const until = yieldedPaced.get(key);
    if (until === undefined) return false;
    if (deps.now().getTime() >= until) { yieldedPaced.delete(key); return false; }
    return true;
  };
  const postingItems = new Map<string, { lane: string; provider: string; postingId: number }>();
  const retryItems = new Map<string, { lane: string; provider: string; postingId: number; queuedAt: string }>();
  const heavyItems = new Map<string, { lane: string; provider: string; postingId: number; queuedAt: string }>();
  const completedRetryItems = new Set<string>();
  const completedHeavyItems = new Set<string>();
  // A successfully executed posting is terminal for this pass. Refresh loops must not re-enqueue it while concurrent workers
  // are observing slightly different snapshots around completion; waiting/paced postings are intentionally NOT terminal here.
  const completedExecutionItems = new Set<string>();
  const buildItems = async (lanes: string[], nowIso: string): Promise<string[]> => {
    const laneItems: string[] = [];
    const posts: { key: string; lane: string; provider: string; postingId: number; queuedAt: string }[] = [];
    for (const lane of lanes) {
      // Execution owns postings, never a lane-level Discovery step. When all postings are waiting/paced (or none are due),
      // the lane contributes no work item to this pass. Discovery lanes remain lane-level work.
      if (groups.get(lane) === "execution") {
        const known = await knownExecutionPostings(db, lane, nowIso);
        for (const k of known) posts.push({ key: `posting:${k.postingId}`, lane, provider: k.provider, postingId: k.postingId, queuedAt: k.queuedAt });
        continue;
      }
      if (pacedHeld(lane)) continue;
      laneItems.push(lane);
    }
    posts.sort((a, b) => compareExecutionOrder({ queuedAt: a.queuedAt, postingId: a.postingId }, { queuedAt: b.queuedAt, postingId: b.postingId }));
    for (const p of posts) { postingItems.set(p.key, { lane: p.lane, provider: p.provider, postingId: p.postingId }); groups.set(p.key, "execution"); itemQueueClass.set(p.key, "execution"); }
    return [...posts.map((p) => p.key), ...(await orderLanesByPick(db, laneItems, groups, nowIso))];
  };
  const buildRetryItems = async (nowIso: string, eligibleLanes: ReadonlySet<string>): Promise<string[]> => {
    const rows = await db.query<{ posting_id: number; provider: string; queued_at: string }>(
      "SELECT posting_id, provider, COALESCE(next_retry_at, first_attempt_at) AS queued_at " +
      "FROM retrieval_retries WHERE retry_exhausted = FALSE AND " +
      "((status = 'throttled') OR (status = 'pending' AND attempt_count > 0)) " +
      "AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY COALESCE(next_retry_at, first_attempt_at), posting_id LIMIT 2000",
      [nowIso],
    );
    const items: Array<{ key: string; lane: string; provider: string; postingId: number; queuedAt: string }> = [];
    for (const r of rows) {
      const lane = onboardingScopeOf(`https://${r.provider}/`).provider;
      if (!eligibleLanes.has(lane) || (await laneGroup(db, lane, nowIso)) !== "execution") continue;
      const key = `retry:${r.posting_id}`;
      if (completedRetryItems.has(key)) continue;
      items.push({ key, lane, provider: r.provider, postingId: r.posting_id, queuedAt: r.queued_at });
    }
    items.sort((a, b) => compareExecutionOrder({ queuedAt: a.queuedAt, postingId: a.postingId }, { queuedAt: b.queuedAt, postingId: b.postingId }));
    for (const r of items) { retryItems.set(r.key, r); itemQueueClass.set(r.key, "retry"); }
    return items.map((r) => r.key);
  };
  const buildHeavyItems = async (nowIso: string, eligibleLanes: ReadonlySet<string>): Promise<string[]> => {
    const rows = await db.query<{ posting_id: number; provider: string; queued_at: string }>(
      "SELECT posting_id, provider, COALESCE(last_attempt_at, first_attempt_at) AS queued_at " +
      "FROM retrieval_retries WHERE retry_exhausted = TRUE AND status IN ('pending','throttled') " +
      "AND (next_retry_at IS NULL OR next_retry_at <= ?) " +
      "ORDER BY COALESCE(last_attempt_at, first_attempt_at), posting_id LIMIT 2000",
      [nowIso],
    );
    const items = rows.map((r) => ({
      key: `heavy:${r.posting_id}`,
      lane: onboardingScopeOf(`https://${r.provider}/`).provider,
      provider: r.provider,
      postingId: r.posting_id,
      queuedAt: r.queued_at,
    })).filter((r) => eligibleLanes.has(r.lane) && !completedHeavyItems.has(r.key));
    items.sort((a, b) => compareExecutionOrder({ queuedAt: a.queuedAt, postingId: a.postingId }, { queuedAt: b.queuedAt, postingId: b.postingId }));
    for (const r of items) { heavyItems.set(r.key, r); itemQueueClass.set(r.key, "heavy"); }
    return items.map((r) => r.key);
  };
  const maintenanceKeys = Object.keys(opts.maintenance ?? {}) as MaintenanceLane[];
  for (const lane of maintenanceKeys) itemQueueClass.set(lane, MAINTENANCE_WORKER_CLASS[lane]);
  const initialEligibleLanes = new Set(workLanes);
  const queue: string[] = [
    ...(await buildItems([...initialEligibleLanes], deps.now().toISOString())),
    ...(await buildHeavyItems(deps.now().toISOString(), initialEligibleLanes)),
    ...(await buildRetryItems(deps.now().toISOString(), initialEligibleLanes)),
    ...maintenanceKeys,
  ];
  const activeByQueue: Record<OnboardingWorkerClass, number> = { execution: 0, discovery: 0, heavy: 0, retry: 0 };
  const queueClassOf = (key: string): OnboardingWorkerClass => itemQueueClass.get(key) ?? (groups.get(key) === "execution" ? "execution" : "discovery");
  {
    const execKeys = queue.filter((k) => groups.get(k) === "execution"), discKeys = queue.filter((k) => groups.get(k) === "discovery");
    const execLanes = workLanes.filter((l) => groups.get(l) === "execution");
    trace("pass.start", {
      size, workerMaxima, eligibleLanes: workLanes.length,
      queued: { executionPostings: execKeys.length, discoveryLanes: discKeys.length, maintenance: Object.keys(opts.maintenance ?? {}).length },
      executionLanes: execLanes.length,
      executionZeroReason: execKeys.length > 0 ? null : execLanes.length === 0 ? "no_execution_lane_has_eligible_work" : "execution_lanes_have_no_due_unclaimed_postings",
    });
  }
  const hostSlots = new HostSlots();
  await hostSlots.refresh(db);
  const hostOf = (key: string): string | undefined => (postingItems.get(key) ?? retryItems.get(key) ?? heavyItems.get(key))?.provider;
  const canStart = (key: string): boolean => {
    const host = hostOf(key);
    return !pacedHeld(key) && (host === undefined || hostSlots.available(host));
  };
  /** The oldest item a worker of `workerClass` can start now: its own queue first, then the queues it helps. */
  const takeNext = (workerClass: OnboardingWorkerClass): string | undefined => {
    if (opts.shouldStop?.()) return undefined;
    // Maintenance is charged to its owning class only, one action at a time.
    const maintenance = activeMaintenance === 0
      ? queue.find((key) => key.startsWith("maintenance:") && queueClassOf(key) === workerClass)
      : undefined;
    const firstStartable = (served: OnboardingWorkerClass): string | undefined =>
      queue.find((key) => !key.startsWith("maintenance:") && queueClassOf(key) === served && canStart(key));
    let pick = maintenance;
    for (const served of CLASS_SERVICE_ORDER[workerClass]) pick ??= firstStartable(served);
    if (pick === undefined) return undefined;
    queue.splice(queue.indexOf(pick), 1);
    if (pick.startsWith("maintenance:")) activeMaintenance++;
    inflight++;
    inflightLanes.add(pick);
    opts.work?.begin(pick);
    activeByQueue[queueClassOf(pick)]++;
    const host = hostOf(pick);
    if (host !== undefined) hostSlots.take(host);
    return pick;
  };
  const releaseGroup = (lane: string): void => {
    inflight--;
    inflightLanes.delete(lane);
    if (lane.startsWith("maintenance:")) activeMaintenance--;
    opts.work?.end(lane);
    activeByQueue[queueClassOf(lane)]--;
    const host = hostOf(lane);
    if (host !== undefined) hostSlots.release(host);
    signalWorkChange();
  };
  // Lanes dequeued and not yet released: a worker leaves only when the queue is empty AND nothing is in flight.
  let inflight = 0;
  let activeMaintenance = 0;
  const inflightLanes = new Set<string>();
  /** Work-conserving refill. Single-flight prevents concurrent idle workers from enqueueing the same lane/posting twice. */
  let refillInFlight: Promise<void> | null = null;
  const refill = async (): Promise<void> => {
    if (refillInFlight) return refillInFlight;
    refillInFlight = (async () => {
      const seenReleases = releases;
      const nowIso = deps.now().toISOString();
      const ready = await readyLanesNow(nowIso);
      const eligibleLanes = new Set(ready);
      const added: string[] = [];
      for (const l of ready) {
        if (inflightLanes.has(l) || queue.includes(l)) continue;
        groups.set(l, await laneGroup(db, l, nowIso));
        added.push(l);
      }
      const fresh = (await buildItems(added, nowIso)).filter((k) => !completedExecutionItems.has(k) && !inflightLanes.has(k) && !queue.includes(k) && !pacedHeld(k));
      const heavyFresh = (await buildHeavyItems(nowIso, eligibleLanes)).filter((k) => !completedHeavyItems.has(k) && !inflightLanes.has(k) && !queue.includes(k));
      const retryFresh = (await buildRetryItems(nowIso, eligibleLanes)).filter((k) => !completedRetryItems.has(k) && !inflightLanes.has(k) && !queue.includes(k));
      queue.push(...fresh, ...heavyFresh, ...retryFresh);
      releasesRefilled = seenReleases;
    })();
    try { await refillInFlight; } finally { refillInFlight = null; }
  };
  /** Runnable Execution demand, derived from the canonical class queue plus in-flight work. */
  const executionDemand = (): number => queue.filter((k) => queueClassOf(k) === "execution").length + activeByQueue.execution;
  let lastExecRefresh = 0;
  /**
   * New due Execution postings enter the queue while Discovery lanes are still queued (the queue is otherwise only refilled
   * when empty, so a freshly due posting would wait behind every Discovery lane). Throttled; FIFO order is preserved.
   */
  let executionRefreshInFlight: Promise<void> | null = null;
  const refreshExecutionOnce = async (): Promise<void> => {
    const t = Date.now();
    if (t - lastExecRefresh < REFILL_WAIT_MS) return;
    lastExecRefresh = t;
    const nowIso = deps.now().toISOString();
    await hostSlots.refresh(db);
    await settleRefusedPostings(db, nowIso);
    // A pass lasts hours: maintenance that fell due after the pass started is offered again (not-due items are dropped at dequeue).
    for (const lane of Object.keys(opts.maintenance ?? {})) {
      if (!queue.includes(lane) && !inflightLanes.has(lane) && (await maintenanceDue(db, lane as MaintenanceLane, nowIso)).due) { itemQueueClass.set(lane, MAINTENANCE_WORKER_CLASS[lane as MaintenanceLane]); queue.push(lane); }
    }
    const ready = await readyLanesNow(nowIso);
    const eligibleLanes = new Set(ready);
    const execLanes: string[] = [];
    for (const l of ready) {
      // Routing may change during this pass when Discovery proves/promotes a Strategy; never cache the old class personality.
      groups.set(l, await laneGroup(db, l, nowIso));
      if (groups.get(l) === "execution") execLanes.push(l);
    }
    const posts = (await buildItems(execLanes, nowIso)).filter((k) => k.startsWith("posting:") && !completedExecutionItems.has(k) && !inflightLanes.has(k) && !queue.includes(k));
    const heavies = (await buildHeavyItems(nowIso, eligibleLanes)).filter((k) => !completedHeavyItems.has(k) && !inflightLanes.has(k) && !queue.includes(k));
    const retries = (await buildRetryItems(nowIso, eligibleLanes)).filter((k) => !completedRetryItems.has(k) && !inflightLanes.has(k) && !queue.includes(k));
    queue.unshift(...posts);
    queue.push(...heavies, ...retries);
    stats.execRefreshed += posts.length;
    if (posts.length > 0) trace("execution.refreshed", { added: posts.length, postingIds: posts.map((k) => Number(k.slice(8))).slice(0, 20), queueLength: queue.length });
  };
  const refreshExecution = async (): Promise<void> => {
    if (executionRefreshInFlight) return executionRefreshInFlight;
    executionRefreshInFlight = refreshExecutionOnce();
    try { await executionRefreshInFlight; } finally { executionRefreshInFlight = null; }
  };
  const results: PoolLaneResult[] = [];
  let metrics: MetricsCollector | undefined; // canonical interval history (Task #725); created once the capacity is known
  let idleMs = 0;
  const rawPush = results.push.bind(results);
  results.push = (...rs: PoolLaneResult[]): number => {
    for (const r of rs) {
      const o = r.outcome;
      stats.dispositions[r.disposition] = (stats.dispositions[r.disposition] ?? 0) + 1;
      if (r.detail?.startsWith("paced:")) stats.pacedYields++;
      if (r.disposition === "error") stats.errors++;
      if (r.disposition === "executed" && o && "postingIds" in o) stats.executedPostings += ((o as { postingIds?: number[] }).postingIds ?? []).length;
      // admission_locked is not a metric disposition: Stop/maintenance won before any claim, so no retrieval operation exists to count (RC-8).
      if (r.disposition !== "admission_locked") metrics?.result(r.disposition, Date.now(), { postings: r.disposition === "executed" && o && "postingIds" in o ? ((o as { postingIds?: number[] }).postingIds ?? []).length : 0, paced: !!r.detail?.startsWith("paced:"), lane: postingItems.get(r.lane)?.lane ?? r.lane });
      trace("item.result", {
        lane: r.lane, disposition: r.disposition, detail: r.detail ?? null,
        action: o?.action ?? null, reason: o && "reason" in o ? (o as { reason?: string }).reason ?? null : null,
        postingIds: o && "postingIds" in o ? (o as { postingIds?: number[] }).postingIds ?? null : null,
        runStatus: o && "run" in o ? (o as { run?: { status?: string; stopReason?: string | null } }).run?.status ?? null : null,
        stopReason: o && "run" in o ? (o as { run?: { stopReason?: string | null } }).run?.stopReason ?? null : null,
      });
    }
    return rawPush(...rs);
  };
  // Aggregate configured capacity is an observability denominator only. Admission is owned independently by each class maximum.
  const capacity = size;
  let active = 0;
  let maxConcurrent = 0;
  const prefix = opts.workerPrefix ?? `pool-${process.pid}`;

  // Task #738: the configured aggregation interval is sampled ONCE for this pass; an edit applies to the next pass's collector only.
  const aggregationIntervalMinutes = (await readOnboardingObservabilitySettings(db)).aggregationIntervalMinutes;
  metrics = new MetricsCollector(db, {
    granularitySeconds: aggregationIntervalMinutes * 60,
    capacity: workerMaxima,
    sampleGauges: () => ({
      activeExecution: activeByQueue.execution, activeDiscovery: activeByQueue.discovery, eligibleExecutionDemand: executionDemand(),
      queueExecution: queue.filter((k) => groups.get(k) === "execution").length, queueDiscovery: queue.filter((k) => groups.get(k) === "discovery").length,
      pacedHeldPostings: [...yieldedPaced.keys()].filter((k) => k.startsWith("posting:")).length, pacedHeldLanes: [...yieldedPaced.keys()].filter((k) => k.startsWith("pace:")).length,
    }),
    // Lane claims persist claimedAt; posting leases do not, so no age is invented for them.
    oldestClaimAt: async () => (await listClaims(db, deps.now().toISOString())).filter((c) => !c.stale).map((c) => c.claimedAt).sort()[0] ?? null,
  });
  metrics.begin(Date.now());
  // The ONE source of retrieval attempts is the retrieval cycle's own report (attempted / verified), taken where it is produced: every
  // execute() call, whatever the pool disposition ends up being. Installed for this pass only and restored below.
  const originalExecute = deps.execute;
  // Each attempt arrives as its own event with its own time (the retrieval worker emits it when the attempt settles), so a cycle that
  // outlasts a bucket is split across buckets. A total the executor reports without events cannot be placed in time: unclassified.
  deps.execute = async (req) => {
    let seen = 0;
    const res = await originalExecute({ ...req, onAttempt: (e) => { seen++; metrics?.attempt(e); req.onAttempt?.(e); } });
    if (res && res.attempted > seen) metrics?.unclassifiedAttempts(res.attempted - seen, Date.now());
    return res;
  };
  // Task #737: a pass lasts hours, so alerts cannot wait for its end. After each periodic flush (which closes finished buckets) the evaluator runs once;
  // it gates itself on a NEW closed observed interval, never overlaps itself, and a failure is logged and retried on the next tick.
  let alertsBusy = false;
  const metricsTimer = setInterval(() => void (async () => {
    await metrics?.flush(Date.now());
    if (alertsBusy) return;
    alertsBusy = true;
    try { await evaluateAlertsIfNew(db, new Date().toISOString()); } catch (err) { deps.log?.("alerts.evaluation_failed", { error: err instanceof Error ? err.message : String(err) }); } finally { alertsBusy = false; }
  })(), 30_000);
  metricsTimer.unref?.();
  const emitSummary = (kind: "interval" | "pass_end"): void => {
    const windowMs = Math.max(1, Date.now() - stats.since);
    const busy = stats.busyMs.execution + stats.busyMs.discovery + stats.busyMs.heavy + stats.busyMs.retry + stats.busyMs.maintenance;
    const sec = (ms: number) => Math.round(ms / 1000);
    trace("interval.summary", {
      kind, windowSeconds: sec(windowMs), windowStart: new Date(stats.since).toISOString(), capacity,
      occupancy: { busySeconds: { execution: sec(stats.busyMs.execution), discovery: sec(stats.busyMs.discovery), heavy: sec(stats.busyMs.heavy), retry: sec(stats.busyMs.retry), maintenance: sec(stats.busyMs.maintenance) },
        idleSeconds: Object.fromEntries(Object.entries(stats.idleMs).map(([k, v]) => [k, sec(v)])), utilisation: Math.round((busy / (capacity * windowMs)) * 100) / 100 },
      dequeued: stats.dequeued, dispositions: stats.dispositions, pacedYields: stats.pacedYields, executionRefreshed: stats.execRefreshed, postingsExecuted: stats.executedPostings, errors: stats.errors,
      gauges: { queueExecution: queue.filter((k) => queueClassOf(k) === "execution").length, queueDiscovery: queue.filter((k) => queueClassOf(k) === "discovery").length, queueHeavy: queue.filter((k) => queueClassOf(k) === "heavy").length, queueRetry: queue.filter((k) => queueClassOf(k) === "retry").length,
        activeExecution: activeByQueue.execution, activeDiscovery: activeByQueue.discovery, activeHeavy: activeByQueue.heavy, activeRetry: activeByQueue.retry, executionDemand: executionDemand(),
        pacedHeldPostings: [...yieldedPaced.keys()].filter((k) => k.startsWith("posting:")).length, pacedHeldLanes: [...yieldedPaced.keys()].filter((k) => k.startsWith("pace:")).length, inflight },
    });
    stats = newStats();
  };
  const summaryTimer = setInterval(() => emitSummary("interval"), opts.summaryIntervalMs ?? 3_600_000);
  summaryTimer.unref?.();
  let workGeneration = 0;
  const totalWorkerProcesses = ONBOARDING_WORKER_CLASSES.reduce((n, kind) => n + workerMaxima[kind], 0);
  let initialWorkersRemaining = totalWorkerProcesses;
  const wakeWaiters = new Set<() => void>();
  const signalWorkChange = (): void => { workGeneration++; for (const wake of wakeWaiters) wake(); wakeWaiters.clear(); };
  const waitForWorkChange = async (seen: number): Promise<void> => {
    if (workGeneration !== seen) return;
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout;
      const wake = () => { clearTimeout(timer); wakeWaiters.delete(wake); resolve(); };
      wakeWaiters.add(wake);
      timer = setTimeout(wake, REFILL_WAIT_MS);
      timer.unref?.();
    });
  };
  type SpecializedWorkerHandler = (key: string, workerId: string, nowIso: string) => Promise<void>;

  const runMaintenanceItem = async (key: string, workerId: string, nowIso: string, workerClass: OnboardingWorkerClass): Promise<void> => {
    const runner = opts.maintenance?.[key as MaintenanceLane];
    if (!runner || queueClassOf(key) !== workerClass) throw new Error(`invalid maintenance dispatch: ${key} -> ${workerClass}`);
    if (!(await maintenanceDue(db, key as MaintenanceLane, nowIso)).due) { results.push({ lane: key, disposition: "not_due" }); return; }
    const c = await claim(key, workerId, nowIso, claimPolicy.claimTtlSeconds);
    if (c !== "claimed") { results.push({ lane: key, disposition: c }); return; }
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    let err: string | null = null;
    let summary: unknown = null;
    try { summary = await runner(); } catch (e) { err = e instanceof Error ? e.message : String(e); }
    finally {
      active--;
      await db.query(
        `INSERT INTO onboarding_maintenance_ticks (lane, last_run_at, last_result, last_error) VALUES (?, ?, ?, ?)
         ON CONFLICT(lane) DO UPDATE SET last_run_at = excluded.last_run_at, last_result = excluded.last_result, last_error = excluded.last_error`,
        [key, deps.now().toISOString(), JSON.stringify(summary ?? null).slice(0, 2000), err]);
      await release(key, workerId);
    }
    results.push({ lane: key, disposition: err ? "error" : "stepped", detail: err ?? undefined });
  };

  const runExecutionWorker: SpecializedWorkerHandler = async (key, workerId, nowIso) => {
    const posting = postingItems.get(key);
    if (!posting) throw new Error(`ExecutionWorker received non-execution item: ${key}`);
    const c = await claim(key, workerId, nowIso, claimPolicy.claimTtlSeconds);
    if (c !== "claimed") { results.push({ lane: posting.lane, disposition: c }); return; }
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      const o = await executePosting(deps, posting.lane, posting.postingId, hostConcurrencyCeiling(posting.provider));
      if (o.action === "executed" && o.waiting) {
        holdPaced(key, new Date(deps.now().getTime() + LEASE_REFUSED_HOLD_MS).toISOString()); // another process holds the host's last slot
        results.push({ lane: posting.lane, disposition: "claimed_elsewhere", outcome: o });
      }
      else { completedExecutionItems.add(key); results.push({ lane: posting.lane, disposition: "executed", outcome: o }); }
    } catch (e) {
      holdPaced(key, null);
      results.push({ lane: posting.lane, disposition: "error", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      active--;
      await release(key, workerId);
    }
  };

  const runHeavyRetrievalWorker: SpecializedWorkerHandler = async (key, workerId, nowIso) => {
    const heavy = heavyItems.get(key);
    if (!heavy) throw new Error(`HeavyRetrievalWorker received non-heavy item: ${key}`);
    const c = await claim(key, workerId, nowIso, claimPolicy.claimTtlSeconds);
    if (c !== "claimed") { results.push({ lane: heavy.lane, disposition: c }); return; }
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      const res = await deps.execute({
        mode: "heavy", capacityLimit: hostConcurrencyCeiling(heavy.provider), runId: 0,
        stepSeq: Math.floor(Date.parse(nowIso) / 1000), lanes: [heavy.provider], postingIds: [heavy.postingId],
      });
      completedHeavyItems.add(key);
      results.push({ lane: heavy.lane, disposition: res && res.attempted > 0 ? "executed" : "claimed_elsewhere", detail: `heavy:${heavy.postingId}` });
    } catch (e) {
      holdPaced(key, null);
      results.push({ lane: heavy.lane, disposition: "error", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      active--;
      await release(key, workerId);
    }
  };

  const runDelayedRetryWorker: SpecializedWorkerHandler = async (key, workerId, nowIso) => {
    if (key.startsWith("maintenance:")) { await runMaintenanceItem(key, workerId, nowIso, "retry"); return; }
    const retry = retryItems.get(key);
    if (!retry) throw new Error(`DelayedRetryWorker received non-retry item: ${key}`);
    const c = await claim(key, workerId, nowIso, claimPolicy.claimTtlSeconds);
    if (c !== "claimed") { results.push({ lane: retry.lane, disposition: c }); return; }
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      const res = await deps.execute({
        mode: "retry", capacityLimit: hostConcurrencyCeiling(retry.provider), runId: 0,
        stepSeq: Math.floor(Date.parse(nowIso) / 1000), lanes: [retry.provider], postingIds: [retry.postingId],
      });
      if (res && res.attempted > 0) {
        completedRetryItems.add(key);
        results.push({ lane: retry.lane, disposition: "executed", detail: `retry:${retry.postingId}` });
      } else {
        holdPaced(key, null); // nothing was attempted: offering it again at once would spin
        results.push({ lane: retry.lane, disposition: "claimed_elsewhere", detail: `retry:${retry.postingId}` });
      }
    } catch (e) {
      holdPaced(key, null);
      results.push({ lane: retry.lane, disposition: "error", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      active--;
      await release(key, workerId);
    }
  };

  const runDiscoveryWorker: SpecializedWorkerHandler = async (key, workerId, nowIso) => {
    if (key.startsWith("maintenance:")) { await runMaintenanceItem(key, workerId, nowIso, "discovery"); return; }
    const c = await claim(key, workerId, nowIso, claimPolicy.claimTtlSeconds);
    if (c !== "claimed") { results.push({ lane: key, disposition: c }); return; }
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      const o = await advanceLane(deps, key);
      // Discovery waiting is posting-owned; the worker always releases its claim after this step. A lane whose step is
      // waiting, or whose run ended, is not re-offered at once: it would spin while other work runs.
      if (("waiting" in o && o.waiting) || ("run" in o && o.run.status !== "running")) holdPaced(key, null);
      if (o.action === "executed") { results.push({ lane: key, disposition: o.waiting ? "yielded_waiting" : "executed", outcome: o }); }
      else if (o.action === "skipped") { holdPaced(key, null); results.push({ lane: key, disposition: "skipped", detail: o.reason, outcome: o }); }
      else if (o.action === "finished") { results.push({ lane: key, disposition: "finished", outcome: o }); }
      else if (o.run.status !== "running") { results.push({ lane: key, disposition: "stepped", outcome: o }); }
      else results.push({ lane: key, disposition: o.waiting ? "yielded_waiting" : "stepped", outcome: o });
    } catch (e) {
      holdPaced(key, null);
      results.push({ lane: key, disposition: "error", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      active--;
      await release(key, workerId);
    }
  };

  const specializedWorkers: Record<OnboardingWorkerClass, SpecializedWorkerHandler> = {
    execution: runExecutionWorker,
    discovery: runDiscoveryWorker,
    heavy: runHeavyRetrievalWorker,
    retry: runDelayedRetryWorker,
  };

  const worker = async (workerClass: OnboardingWorkerClass, n: number): Promise<void> => {
    const workerId = `${prefix}-${workerClass}-w${n}`;
    let firstDequeue = true;
    for (;;) {
      // The initial queue was built immediately before workers start; re-querying PostgreSQL here only staggers startup
      // and can leave configured slots unused for short work. Refresh on subsequent dequeues, when new work may have become due.
      const initialAttempt = firstDequeue;
      if (!firstDequeue && Date.now() - lastExecRefresh >= BUSY_REFRESH_MS) await refreshExecution();
      firstDequeue = false;
      let lane = takeNext(workerClass);
      if (initialAttempt && initialWorkersRemaining > 0) {
        // Every configured worker gets one initial look before an empty class may exit. This closes the startup race
        // without letting a worker consume another class's queue or wait forever on incompatible/future work.
        initialWorkersRemaining--;
        if (initialWorkersRemaining === 0) signalWorkChange();
      }
      let idleSince: number | null = null;
      let idleReason = "unknown";
      while (lane === undefined && !opts.shouldStop?.() && (initialWorkersRemaining > 0 || inflight > 0 || releases > releasesRefilled)) {
        if (idleSince === null) {
          idleSince = Date.now();
          idleReason = queue.length === 0 ? "queue_empty_work_in_flight" : "no_dequeueable_item";
        }
        const seen = workGeneration;
        if (initialWorkersRemaining > 0 || inflight > 0) await waitForWorkChange(seen);
        if (opts.shouldStop?.()) break;
        if (queue.length === 0 || (inflight === 0 && releases > releasesRefilled)) await refill();
        await refreshExecution();
        lane = takeNext(workerClass);
      }
      if (idleSince !== null) { idleMs += Date.now() - idleSince; stats.idleMs[idleReason] = (stats.idleMs[idleReason] ?? 0) + (Date.now() - idleSince); metrics?.idle((["queue_empty_work_in_flight", "no_dequeueable_item"].includes(idleReason) ? idleReason : "unknown") as IdleReason, idleSince, Date.now()); }
      if (lane === undefined) { if (opts.shouldStop?.()) trace("worker.exit", { worker: workerId, reason: "stop_requested" }); return; }
      beginDispatch(workerId);
      startedAt.set(lane, Date.now());
      stats.dequeued[kindOf(lane)]++;
      metrics?.dequeued(kindOf(lane), Date.now());
      {
        const pi = postingItems.get(lane);
        trace("item.dequeued", { worker: workerId, key: lane, group: groups.get(lane) ?? null, lane: pi?.lane ?? lane, postingId: pi?.postingId ?? null,
          maintenance: lane.startsWith("maintenance:"), workerClass, activeInClass: activeByQueue[workerClass], queueLeft: queue.length });
      }
      try {
        const nowIso = deps.now().toISOString();
        await specializedWorkers[queueClassOf(lane)](lane, workerId, nowIso);
      } finally {
        endDispatch(workerId);
        const t0 = startedAt.get(lane);
        if (t0 !== undefined) { stats.busyMs[kindOf(lane)] += Date.now() - t0; metrics?.busy(kindOf(lane), t0, Date.now(), postingItems.get(lane)?.lane ?? retryItems.get(lane)?.lane ?? lane); }
        releaseGroup(lane);
      }
    }
  };
  // Task #773: the pass ends only when EVERY worker settled (allSettled): a rejected worker can no longer end the pass, close the pass DB
  // and leave the other workers running detached with their lane claims. The first rejection is rethrown afterwards, unchanged.
  const prefixOwn = opts.workerPrefix ?? `pool-${process.pid}`;
  try {
    const workerRuns: Promise<void>[] = [];
    for (const kind of ONBOARDING_WORKER_CLASSES) {
      for (let i = 1; i <= workerMaxima[kind]; i++) workerRuns.push(worker(kind, i));
    }
    const settled = await Promise.allSettled(workerRuns);
    const orphaned = await releaseOwnClaims(db, prefixOwn).catch(() => [] as string[]);
    if (orphaned.length > 0) deps.log?.("onboarding.lane_claims_reclaimed", { lanes: orphaned, prefix: prefixOwn });
    const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected) throw rejected.reason;
  } finally {
    clearInterval(summaryTimer); clearInterval(metricsTimer);
    deps.execute = originalExecute;
    await metrics.flush(Date.now(), true);
    await reportCollectorHealth(db, deps, metrics, new Date().toISOString());
  } // never rejects: history is best-effort, the pass result is not
  emitSummary("pass_end");
  const byDisposition: Record<string, number> = {};
  for (const r of results) byDisposition[r.disposition] = (byDisposition[r.disposition] ?? 0) + 1;
  trace("pass.end", { size, capacity, workerMaxima, maxConcurrent, items: results.length, byDisposition, workerIdleSeconds: Math.round(idleMs / 1000),
    executionDemandLeft: executionDemand() });
  return { capacity: size, lanes: results, maxConcurrent };
}

/**
 * Scheduling stays isolated from metric persistence, but a failed history write must not look like "no data": a structured error
 * event (logged at ERROR by the orchestrator) plus a maintenance-evidence row (lane metrics-collector). A later clean final flush
 * clears that row's error. Never throws.
 */
async function reportCollectorHealth(db: DbDriver, deps: OrchestratorDeps, metrics: MetricsCollector, nowIso: string): Promise<void> {
  try {
    const d = metrics.diagnostics();
    if (d.unresolvedError !== null || d.pendingBuckets.length > 0) { // CURRENT failure only; a recovered transient error is history, not a failure
      deps.log?.("metrics.flush_failed", { lifetimeErrors: d.lifetimeErrors, pendingBuckets: d.pendingBuckets.slice(0, 20), lastError: d.unresolvedError });
      await db.query(
        `INSERT INTO onboarding_maintenance_ticks (lane, last_run_at, last_result, last_error) VALUES ('metrics-collector', ?, ?, ?)
         ON CONFLICT(lane) DO UPDATE SET last_run_at = excluded.last_run_at, last_result = excluded.last_result, last_error = excluded.last_error`,
        [nowIso, JSON.stringify({ lifetimeErrors: d.lifetimeErrors, pendingBuckets: d.pendingBuckets.length }), d.unresolvedError ?? "metric history write failed"]);
    } else {
      await db.query("UPDATE onboarding_maintenance_ticks SET last_error = NULL, last_run_at = ?, last_result = 'ok' WHERE lane = 'metrics-collector' AND last_error IS NOT NULL", [nowIso]);
    }
  } catch { /* diagnostics must never affect a pass */ }
}
