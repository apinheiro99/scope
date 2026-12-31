// src/runtime-control/occurrence-scheduler.ts — the shared runtime-control wiring for OCCURRENCE-based schedulers (ADR-0075 shape B; Taiga SCOPE
// Story #749 / Task #755). Written once for the pattern every scheduler copies (Ranking first); it knows no job. A scheduler keeps its
// own cadence, claim row and child process; this file owns admission, in-flight accounting, resource tracking and reporting:
//  - admission is folded into the occurrence claim statement (admissionPredicate), so Stop/maintenance and the claim cannot race;
//  - an occurrence that is already claimed is in-flight work: Stop/maintenance blocks the NEXT claim, never the current run;
//  - the scheduler holds no DB handle between ticks (one open-use-close per call); the child process is a tracked resource while it runs;
//  - the report cadence is a light heartbeat (open-write-close) plus a report at every state change, including an admission flip while the
//    scheduler sleeps between ticks; the file fence silences all of it (RC-4).
import { DbDriver } from "../db/driver.ts";
import { admissionPredicate, type AdmissionPredicate } from "./claim.ts";
import { RuntimeControlClient, type AdmissionDecision, type WithDb, type WorkToken } from "./client.ts";
import { readModuleProcessState, registerModule } from "./store.ts";
import { recoverOrphanedOccurrences, type RecoveredOccurrence, type RunningOccurrence } from "../../lib/scheduler-occurrence-store.ts";

export interface SchedulerRuntimeControlOptions {
  moduleKey: string;
  dbPath: string;
  /** the file-based maintenance fence; while true nothing here opens the DB (RC-4) */
  fenceActive?: () => boolean;
  now?: () => Date;
  /** liveness cadence (default 30 s: the module's report_interval_ms is 30 s, stale after 3 intervals) */
  heartbeatMs?: number;
  /** how often a running occurrence re-reads admission so a Stop reads as draining promptly (default 5 s) */
  admissionPollMs?: number;
}

/** True when `pid` is a live process (EPERM means it exists but belongs to someone else). */
export function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface OccurrenceLivenessEvidence {
  /** pid in the module's last runtime-control report (the process that claimed, if it is not this one) */
  reportedPid: number | null;
  /** child_process resources in that report */
  childPids: number[];
  ownPid: number;
  bootedAt: Date;
  now: Date;
  /** a claim younger than this, made after this process booted, is this process's own claim not yet reported */
  graceMs: number;
  isAlive?: (pid: number) => boolean;
}

/**
 * Whether a `running` occurrence is still genuinely in flight (Task #803). Process evidence first: the reporting scheduler process (when it is not
 * this one) or its child process being alive means the work is live. Otherwise a claim made BEFORE this process booted belongs to a dead previous
 * life; only a claim made after boot and younger than the grace (the window between our own claim and our first in-flight report) is live.
 */
export function occurrenceIsLive(row: RunningOccurrence, ev: OccurrenceLivenessEvidence): boolean {
  const alive = ev.isAlive ?? isPidAlive;
  if (ev.reportedPid !== null && ev.reportedPid !== ev.ownPid && alive(ev.reportedPid)) return true;
  if (ev.childPids.some((p) => p !== ev.ownPid && alive(p))) return true;
  const started = row.startedAt ? Date.parse(row.startedAt) : NaN;
  if (Number.isNaN(started)) return false;
  return started >= ev.bootedAt.getTime() && ev.now.getTime() - started < ev.graceMs;
}

export function createSchedulerRuntimeControl(opts: SchedulerRuntimeControlOptions) {
  const fenced = () => (opts.fenceActive ? opts.fenceActive() : false);
  const now = () => (opts.now ? opts.now() : new Date());
  const withDb: WithDb = async (fn) => {
    const d = new DbDriver(opts.dbPath);
    try { return await fn(d); } finally { await d.close(); }
  };
  const client = new RuntimeControlClient({ moduleKey: opts.moduleKey, withDb, fenceActive: fenced, now });
  let heartbeat: NodeJS.Timeout | null = null;
  let watcher: NodeJS.Timeout | null = null;
  const beats = new Set<Promise<void>>();
  /** A beat never throws into the timer; it is remembered until it ends so `stop` can wait for its queries. */
  const runBeat = (beat: () => Promise<unknown>): void => {
    if (beats.size > 0) return; // one beat at a time: a slow database must not queue them up
    const running: Promise<void> = beat().then(() => undefined, () => undefined).finally(() => { beats.delete(running); });
    beats.add(running);
  };

  return {
    client,

    /** Idempotent. The five scheduler modules are seeded by migration v57; this keeps a scheduler working on a database that lacks the seed. */
    async register(initialDesired: "on" | "off"): Promise<void> {
      await withDb((db) => registerModule(db, { moduleKey: opts.moduleKey, shape: "scheduler", initialDesired }, now()));
    },

    /** The admission decision for this tick. Fenced => locked without opening the DB. */
    admit(): Promise<AdmissionDecision> { return client.admit(); },

    /**
     * The tick's admission gate (Taiga SCOPE Task #802 / Issue #796). Fails CLOSED: runtime control is the only desired-state authority, so an
     * admit/read error yields null, which must not authorize a claim. There is no pre-runtime-control fallback.
     */
    async admitOrDeny(): Promise<AdmissionDecision | null> {
      try { return await client.admit(); } catch { return null; }
    },

    /**
     * Recovers occurrences of `jobKey` left `running` by a scheduler that died after the claim (Task #803, Issue #798). Called at the start of every
     * tick, before admission, so a Stop or a locked state does not leave a dead occurrence running. Skipped while fenced (no DB access) and while
     * this process has work in flight. The decision is process evidence (see occurrenceIsLive); the writer is the shared occurrence store.
     */
    async recoverOrphans(jobKey: string): Promise<RecoveredOccurrence[]> {
      if (fenced() || client.inFlight > 0) return [];
      return withDb(async (db) => {
        const st = await readModuleProcessState(db, opts.moduleKey);
        let childPids: number[] = [];
        try {
          childPids = (JSON.parse(st?.resources ?? "[]") as { kind: string; id: string }[]).filter((r) => r.kind === "child_process").map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
        } catch { /* unreadable resources are no evidence of life */ }
        const ev: OccurrenceLivenessEvidence = { reportedPid: st?.pid ?? null, childPids, ownPid: process.pid, bootedAt: new Date(Date.now() - process.uptime() * 1000), now: now(), graceMs: 120_000 };
        return recoverOrphanedOccurrences(db, { jobKey, now: now(), isLive: (row) => occurrenceIsLive(row, ev) });
      });
    },

    /**
     * The tick's single gate (Task #803 + #802): orphan recovery FIRST, then admission. Recovery failure is never read as "no orphans": it is
     * surfaced through `onEvent` AND published as the module's error state, and the tick admits NOTHING (null), because the ledger truth is unknown.
     * The next tick retries the same idempotent recovery; a successful recovery clears the error. One handling pattern for every scheduler.
     */
    async admitAfterRecovery(jobKey: string, onEvent: (e: { kind: "recovered"; occurrences: RecoveredOccurrence[] } | { kind: "recovery_failed"; message: string }) => void): Promise<AdmissionDecision | null> {
      try {
        const occurrences = await this.recoverOrphans(jobKey);
        if (client.errorCode === "occurrence_recovery_failed") client.setError(null);
        if (occurrences.length > 0) onEvent({ kind: "recovered", occurrences });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        client.setError({ code: "occurrence_recovery_failed", module: opts.moduleKey, detail: message });
        onEvent({ kind: "recovery_failed", message });
        return null;
      }
      return this.admitOrDeny();
    },

    /** The predicate to AND into the occurrence claim; null while fenced (the fence file is outside the DB). */
    claimAdmission(nowIso: string = now().toISOString()): AdmissionPredicate | null {
      return fenced() ? null : admissionPredicate(opts.moduleKey, nowIso);
    },

    /** A claimed occurrence is in-flight work until it is finished. */
    beginOccurrence(scheduledFor: string): WorkToken { return client.beginWork({ kind: "occurrence", id: scheduledFor }); },
    endOccurrence(token: WorkToken): void { client.endWork(token); },
    /** The child process the occurrence spawned is an owned resource until it exits (not releasable early: it is the work itself). */
    trackChild(pid: number | undefined): void { if (pid) client.trackResource({ kind: "child_process", id: String(pid), releasable: false }); },
    releaseChild(pid: number | undefined): void { if (pid) client.releaseResource("child_process", String(pid)); },

    report(): Promise<void> { return client.report(); },

    /**
     * End-of-tick state: re-read admission and publish it. The first report after a boot reads `starting`; a tick that found nothing to do
     * is already settled, so it converges to idle/stopped in the same call instead of showing `starting` until the next (possibly hours away) tick.
     */
    async settle(): Promise<void> {
      await client.admit();
      await client.report();
      if (client.lastOperational === "starting") await client.report();
    },

    /** Process-lifetime liveness: the heartbeat timer is the one resource a sleeping scheduler owns (not releasable). */
    start(): void {
      if (heartbeat) return;
      client.trackResource({ kind: "timer", id: "heartbeat", releasable: false });
      // A scheduler sleeps between ticks (possibly for hours), so a Stop/Start issued meanwhile would only be reported at the next tick. While
      // idle the liveness beat therefore also re-reads admission and publishes the state when it flipped (idle <-> stopped), so the control
      // plane observes a sleeping scheduler converge within one beat. Otherwise it stays a light heartbeat.
      heartbeat = setInterval(() => {
        runBeat(async () => {
          if (client.inFlight > 0) return client.report();
          const before = client.locked;
          await client.admit();
          if (client.locked === before) return client.heartbeat();
          await client.report();
          if (client.lastOperational === "starting") await client.report(); // a sleeping scheduler has nothing to start: settle like the end of a tick
        });
      }, opts.heartbeatMs ?? 30_000);
      heartbeat.unref();
    },
    /** The timers end at once; the promise resolves when the last beat has released its connection. */
    async stop(): Promise<void> {
      if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
      this.stopWatching();
      client.releaseResource("timer", "heartbeat");
      await Promise.all(beats);
    },

    /** While an occurrence runs: re-read admission so a Stop/maintenance reads as draining without waiting for the next tick. */
    watchAdmission(): void {
      if (watcher) return;
      watcher = setInterval(() => {
        runBeat(async () => {
          const before = client.locked;
          await client.admit();
          if (client.locked !== before) await client.report();
        });
      }, opts.admissionPollMs ?? 5000);
      watcher.unref();
    },
    stopWatching(): void { if (watcher) { clearInterval(watcher); watcher = null; } },
  };
}
