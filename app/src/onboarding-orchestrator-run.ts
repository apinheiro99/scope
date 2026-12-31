#!/usr/bin/env node
// src/onboarding-orchestrator-run.ts — the process that OWNS provider onboarding (Taiga SCOPE Story #612 / Tasks #640, #655).
// Persistent by design: all state is in the database, so it can be started, killed and restarted by systemd (or by hand)
// and resumes from the persisted checkpoint. It executes each step with the provider-scoped retrieval runner over EXACT posting
// ids (never a global drain), and it refuses to run while the legacy blind retrieval-retry scheduler is enabled.
//   --once            one pass over the lanes with work (default)
//   --loop [--interval-seconds N]   keep going until every lane is idle or finished
//   --db FILE         database (default PostgreSQL)
import { recordMaintenanceTick } from "./onboarding-maintenance-tick-store.ts";
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { createLogger, readLoggingPolicy } from "./logger.ts";
import { advanceLane, eligibleLanes, type OrchestratorDeps, type TickOutcome } from "./onboarding-orchestrator.ts";
import { runDiscoveryStep } from "./retrieval-retry-run.ts";
import { runPoolPass } from "./onboarding-pool.ts";
import { releaseOrphanClaims } from "./onboarding-claims.ts";
import { reevaluationCatchUp } from "./retrieval-recheck.ts";
import { registerUnverifiedPostings } from "./retrieval-intake.ts";
import { runSelfAudit } from "./retrieval-self-audit.ts";
import { maintainMetricsIfDue, readRetentionPolicy } from "./onboarding-metrics-retention.ts";
import { evaluateAlertsIfNew } from "./onboarding-alerts.ts";
import { MAINTENANCE_RECHECK_MS, maintenanceFenceActive } from "./maintenance/state.ts";
import { createOnboardingRuntimeControl } from "./onboarding-runtime-control.ts";
import { discoverRecipes, reprobeBlocked, repairContentHolds, runStrategyHealth } from "./onboarding-recovery.ts";
import { ensureProviderRetryCapacitySchema } from "./provider-retry-capacity.ts";
import { ensurePostingOwnedTimingSchema } from "./onboarding-throughput-migration.ts";
import { ensureSpecializedWorkerPoolsSchema } from "./onboarding-worker-pools-migration.ts";

/** Low-cost re-probe of a blocked lane: one GET of its root; green = reachable and not an obvious bot/login wall. */
async function probeLane(lane: string): Promise<boolean> {
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(lane)) return false;
  try {
    const res = await fetch(`https://${lane}/`, { redirect: "follow", signal: AbortSignal.timeout(10_000) });
    return res.status < 400;
  } catch {
    return false;
  }
}

const COMPONENT = "onboarding-orchestrator";
const TRACE_COMPONENT = "onboarding-trace";

/** One pass: every lane with work gets at most `maxStepsPerLane` steps. Returns what happened, lane by lane. */
export async function runOrchestratorPass(deps: OrchestratorDeps, opts: { maxStepsPerLane?: number } = {}): Promise<{ lane: string; outcomes: TickOutcome[] }[]> {
  const out: { lane: string; outcomes: TickOutcome[] }[] = [];
  for (const lane of await eligibleLanes(deps.db)) {
    const outcomes: TickOutcome[] = [];
    for (let i = 0; i < (opts.maxStepsPerLane ?? 50); i++) {
      const o = await advanceLane(deps, lane);
      outcomes.push(o);
      if (o.action !== "stepped" || o.run.status !== "running" || o.waiting) break;
    }
    out.push({ lane, outcomes });
  }
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const dbPath = arg("--db") ?? runtimeDatabaseTarget();
  const loop = argv.includes("--loop");
  const intervalMs = Number(arg("--interval-seconds") ?? 60) * 1000;
  // Runtime control (Task #753): how often a stopped supervisor re-reads its desired state, and how often an admitted pass re-reads admission.
  const wakeMs = Number(arg("--admission-poll-seconds") ?? 5) * 1000;
  const rc = createOnboardingRuntimeControl({ dbPath, fenceActive: () => maintenanceFenceActive(), admissionPollMs: Math.min(1000, wakeMs) });
  const runId = `onboarding-${Date.now().toString(36)}`;
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { stopping = true; });
  const nap = async (ms: number) => { for (let t = 0; t < ms && !stopping; t += 500) await new Promise((r) => setTimeout(r, Math.min(500, ms - t))); };
  // Task #687: the supervisor heartbeat (lane "supervisor" in onboarding_maintenance_ticks) is what API/MCP/Health read.
  const beatOn = (db: DbDriver, result: unknown, error: string | null) => recordMaintenanceTick(db, 'supervisor', new Date().toISOString(), JSON.stringify(result).slice(0, 2000), error);
  const beat = (result: unknown, error: string | null) => rc.withDb((db) => beatOn(db, result, error));

  // Bootstrap needs the DB (migrate, logging policy, orphan claims), so it waits for the maintenance fence to lift and runs once.
  let booted: { logger: ReturnType<typeof createLogger>; traceLogger: ReturnType<typeof createLogger>; logPolicy: Awaited<ReturnType<typeof readLoggingPolicy>> } | null = null;
  const boot = async () => {
    if (booted) return booted;
    const db = rc.openPassDb();
    try {
      await ensurePostingOwnedTimingSchema(db);
      await ensureProviderRetryCapacitySchema(db);
      await ensureSpecializedWorkerPoolsSchema(db);
      const logPolicy = await readLoggingPolicy(db);
      const logger = createLogger({ component: COMPONENT, jobId: "onboarding-orchestrator" });
      // Decision trace and aggregates have their own file (own day cap): child process.output used to fill the shared day file
      // and silently drop every trace line after the cap.
      const traceLogger = createLogger({ component: TRACE_COMPONENT, jobId: "onboarding-orchestrator" });
      // The log-capture wrapper prunes only the component it captures; the trace file has no other owner.
      traceLogger.prune(logPolicy.retentionDays);
      await rc.register();
      // Single supervisor: claims of a previous process are orphans (checkpoints live in lane_discovery_runs); release them now.
      const orphans = await releaseOrphanClaims(db, runId);
      if (orphans.length) logger.write({ runId, level: "INFO", event: "claims.orphans_released", status: "info", step: "orchestrator", metadata: { lanes: orphans }, policy: logPolicy });
      booted = { logger, traceLogger, logPolicy };
    } finally { await rc.releasePassDb(); }
    return booted;
  };
  const report = () => rc.client.report().catch((e: unknown) => console.error(JSON.stringify({ at: new Date().toISOString(), event: "runtime_control.report_failed", error: e instanceof Error ? e.message : String(e) })));

  let lastProgress = false;
  let lastStoppedBeat = 0;
  try {
    while (!stopping) {
      // RC-4: while the maintenance fence is active nothing below opens the database (no heartbeat, no admission read, no report).
      if (maintenanceFenceActive()) {
        if (!loop) break;
        await nap(MAINTENANCE_RECHECK_MS);
        continue;
      }
      const { logger, traceLogger, logPolicy } = await boot();
      const decision = await rc.client.admit();
      if (decision.admission === "locked") {
        // Stopped (or Stop requested): no pass, no dequeue, no DB handle between these short checks.
        await report();
        if (Date.now() - lastStoppedBeat >= 60_000) { lastStoppedBeat = Date.now(); await beat({ state: "stopped", reasons: decision.reasons }, null).catch(() => undefined); }
        if (!loop) break;
        await nap(wakeMs);
        continue;
      }
      const db = rc.openPassDb();
      let live: NodeJS.Timeout | null = null;
      let progressedNext = false;
      try {
        const deps: OrchestratorDeps = {
          db,
          now: () => new Date(),
          log: (event, metadata) => (event.startsWith("trace.") ? traceLogger : logger).write({ runId, level: event.endsWith("_failed") ? "ERROR" : "INFO", event, status: event.endsWith("_failed") ? "failed" : "info", step: "orchestrator", metadata: metadata ?? {}, policy: logPolicy }),
          execute: async ({ mode, capacityLimit, runId: onboardingRun, stepSeq, lanes, postingIds, strategy, onAttempt }) => {
            return runDiscoveryStep(dbPath, `${runId}-r${onboardingRun}s${stepSeq}`, { mode, capacityLimit, lanes, postingIds, strategy, onAttempt }, { shouldStop: () => stopping || rc.shouldStop() });
          },
        };
        try {
          // The heartbeat and the runtime-control report renew while a pass is in flight (a pass can last many minutes).
          rc.client.trackResource({ kind: "timer", id: "heartbeat" });
          live = setInterval(() => { void beatOn(db, { state: "running" }, null).catch(() => undefined); void report(); }, 30_000);
          live.unref();
          rc.startAdmissionWatcher();
          await report();
          // ADR-0093: four specialized worker classes with independent maxima and persisted claims.
          await beatOn(db, { state: "running" }, null);
          const pass = await runPoolPass(deps, {
            workerPrefix: runId, shouldStop: () => stopping || rc.shouldStop(),
            admission: rc.admission, work: rc.work,
            maintenance: {
              "maintenance:expired-recheck": async () => (await import("./expired-recheck-run.ts")).runOnce(dbPath, `${runId}-recheck`),
              "maintenance:revalidation": async () => (await import("./liveness-revalidation-run.ts")).runOnce(dbPath, `${runId}-reval`),
              "maintenance:discovery": async () => ({ results: (await discoverRecipes(db, new Date().toISOString())).map((r) => `${r.host}:${r.promoted ? "promoted" : r.reason}`) }),
              // Task #892: the hourly lane that hosted these was retired with Slow cadence; they ride the existing hourly strategy-health lane.
              "maintenance:strategy-health": async () => ({ results: await runStrategyHealth(db, new Date().toISOString()), intake: await registerUnverifiedPostings(db, { now: new Date().toISOString() }), selfAudit: await runSelfAudit(db, new Date().toISOString()), contentRepair: (await repairContentHolds(db, new Date().toISOString())).length, reevaluationSettled: (await reevaluationCatchUp(db, new Date().toISOString())).settled.length }),
              "maintenance:reprobe": async () => ({ results: await reprobeBlocked(db, new Date().toISOString(), probeLane) }),
            },
          });
          // Task #729: roll closed hours up, then enforce the 30/60/90-day tiers. Metric tables only; best-effort, never fails a pass.
          await readRetentionPolicy(db).then((policy) => maintainMetricsIfDue(db, new Date().toISOString(), policy)).catch((err: unknown) => {
            // never fails a pass, never invisible: the tick row carries last_error (maintainMetrics) and the failure is logged here
            logger.write({ runId, level: "ERROR", event: "metrics.maintenance_failed", status: "failed", step: "orchestrator", error: err, policy: logPolicy });
          });
          // Task #737: alerts are derived from CLOSED metric intervals; the evaluator itself gates on a new closed interval, so this costs one SELECT per pass.
          await evaluateAlertsIfNew(db, new Date().toISOString()).catch((err: unknown) => {
            logger.write({ runId, level: "ERROR", event: "alerts.evaluation_failed", status: "failed", step: "orchestrator", error: err, policy: logPolicy });
          });
          console.log(JSON.stringify({ at: new Date().toISOString(), workerCapacity: pass.capacity, maxConcurrent: pass.maxConcurrent, lanes: pass.lanes.map((l) => ({ lane: l.lane, disposition: l.disposition, detail: l.detail ?? null })) }, null, 1));
          lastProgress = pass.lanes.some((l) => ["executed", "stepped", "finished"].includes(l.disposition) && !String(l.lane).startsWith("maintenance:"));
          await beatOn(db, { state: "ok", workerCapacity: pass.capacity, maxConcurrent: pass.maxConcurrent, lanes: pass.lanes.length }, null);
        } catch (e) {
          // A failed pass is recorded and retried on the next interval; the daemon itself stays alive.
          await beatOn(db, { state: "error" }, e instanceof Error ? e.message : String(e)).catch(() => undefined);
          console.error(JSON.stringify({ at: new Date().toISOString(), event: "pass.error", error: e instanceof Error ? e.message : String(e) }));
          if (!loop) throw e;
        }
        // Work-conserving: the next pass starts after a short yield when the pass progressed OR the CURRENT state still has eligible
        // lanes (decided from live eligibility, not only from the last pass); the long interval applies only when nothing is eligible.
        if (loop && !rc.shouldStop()) progressedNext = lastProgress || (await eligibleLanes(db, new Date().toISOString())).length > 0;
      } finally {
        // Quiescent: release everything this pass owned (timers, then the DB handle) before napping.
        rc.stopAdmissionWatcher();
        if (live) clearInterval(live);
        rc.client.releaseResource("timer", "heartbeat");
        await rc.releasePassDb();
      }
      // The pass is over: re-read admission and publish idle (admitted) or stopped (Stop/maintenance arrived during the pass).
      if (!maintenanceFenceActive()) { await rc.client.admit(); await report(); }
      // A daemon (--loop) never exits because a pass found nothing to step: fast-path or idle passes keep it alive.
      if (!loop) break;
      // A Stop that arrived during the pass is re-checked at the wake cadence, so Start does not wait for the long interval.
      if (rc.client.locked) await nap(wakeMs);
      else if (progressedNext) await new Promise<void>((resolve) => setImmediate(resolve));
      else await nap(intervalMs);
    }
  } finally {
    await rc.releasePassDb();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
