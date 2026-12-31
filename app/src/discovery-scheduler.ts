#!/usr/bin/env node
/**
 * ATS Source Discovery scheduler (Taiga SCOPE Story #196, Epic #186) — same pattern as
 * src/scan-scheduler.ts and src/rank-scheduler.ts, so there is exactly one scheduling idiom in the
 * codebase. Each occurrence runs `src/ats-source-discovery.ts run` as a child process: it reads the
 * Canonical Postings signals and records candidate ATS boards in the `sources` registry as `proposed`,
 * with its own persisted run (`discovery_runs`). The scheduled run does no network I/O (no probes, no
 * seeds) and never enables a source — promotion proposed -> enabled is an explicit operator command
 * (`node src/ats-source-discovery.ts promote <id>`), see docs/PIPELINE_STAGE_CONTRACTS.md (A7/A8).
 *
 * It is NOT a vacancy sweep. Until Story #196 this job spawned scan-ats-full.ts, a reverse
 * ATS-directory vacancy sweep that never created sources; that script is now a manual / Explorer tool
 * and is not scheduled. The persisted job key stays `discovery` (rename policy: one controlled
 * migration, see the Persisted-key checklist).
 *
 * Isolation: the stage reads posting_sources and writes only sources/discovery_runs in short
 * transactions; it takes no pipeline lock and touches no funnel table, so a Discovery run can never
 * block or fail Email Intake, extraction, enrichment, ranking or scan. A failure is logged and
 * isolated — it never crashes this loop.
 *
 * Poll interval, active window, and enabled flag are read fresh from PostgreSQL's runtime_settings
 * table (lib/runtime-settings-store.ts, migration v15) at the start of every cycle — same live-tunable
 * contract as the scan/rank/Gmail intake schedulers. The job ships disabled; enabling it is an explicit
 * operator action.
 *
 * Persistence: supervised by a systemd --user unit (~/.config/systemd/user/scope-discovery.service,
 * Restart=always) with `loginctl enable-linger`. Install/repair the unit with
 * `node scripts/setup-discovery-scheduler.mjs` (idempotent). Manual one-shot run:
 * `npm run discovery:scheduler` (dev/debug only — dies on process exit, not supervised).
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { jobDef } from "./lib/pipeline-registry.ts";
import { readLoggingPolicy, createLogger, type WriteLogLineInput, type LoggingPolicy } from "./logger.ts";
import { isRunDue, msUntilNextRun, computeCurrentOccurrenceAt, type SchedulerTimeConfig } from "../lib/scheduler-time.ts";
import { claimOccurrence, markFinished, discardOccurrence, gcOldOccurrences } from "../lib/scheduler-occurrence-store.ts";
import { maintenanceFenceActive, MAINTENANCE_RECHECK_MS } from "./maintenance/state.ts";
import { createSchedulerRuntimeControl } from "./runtime-control/index.ts";

const runtimeSettingsStore: any = await import("../lib/runtime-settings-store.ts");

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JOB = jobDef("discovery");
const COMPONENT_SCHEDULER = JOB.component;
const COMPONENT_TASK = "discovery-task";
const DB_PATH = runtimeDatabaseTarget();
const JOB_KEY = JOB.key;
const schedulerLog = createLogger({ component: COMPONENT_SCHEDULER, service: JOB.unit, jobId: JOB_KEY });
// Child-run lines: no stdout mirror, because the run's own output is already captured here and a mirror would write every chunk twice.
const taskLog = createLogger({ component: COMPONENT_TASK, service: JOB.unit, jobId: JOB_KEY, mirror: false });

interface Settings {
  discoveryEnabled: boolean;
  discoveryMode: "interval" | "daily";
  discoveryPollIntervalMinutes: number;
  discoveryDailyTime: string | null;
  discoveryTimezone: string | null;
  discoveryScheduleValidSince: string | null;
  discoveryActiveWindowStart: string;
  discoveryActiveWindowEnd: string;
  schedulerOccurrencesRetentionDays: number;
  schedulerOccurrencesRetentionDaysAnomaly: boolean;
  schedulerOccurrencesRetentionDaysRepaired: boolean;
}

async function loadSettings(): Promise<Settings> {
  const driver = new DbDriver(DB_PATH);
  try {
    return await runtimeSettingsStore.getRuntimeSettingsAsync(driver);
  } finally {
    await driver.close();
  }
}

async function loadLoggingPolicy(): Promise<LoggingPolicy> {
  const db = new DbDriver(DB_PATH);
  try {
    return await readLoggingPolicy(db);
  } finally {
    await db.close();
  }
}

function runId(): string {
  return `discovery-${Date.now().toString(36)}`;
}

function schedulerLine(id: string, level: "INFO" | "ERROR", message: string, policy: LoggingPolicy, extra: Pick<WriteLogLineInput, "event" | "status"> = {}): void {
  schedulerLog.write({ runId: id, level, message, policy, ...extra });
}

/** Child-run lines: no stdout mirror, because the run's own output is already captured here and a mirror would write every chunk twice. */
function taskLine(input: Omit<WriteLogLineInput, "logDir" | "component" | "service" | "jobId">): void {
  taskLog.write(input);
}

function toTimeConfig(settings: Settings): SchedulerTimeConfig {
  return settings.discoveryMode === "daily"
    ? { mode: "daily", dailyTime: settings.discoveryDailyTime as string, timezone: settings.discoveryTimezone, validSince: settings.discoveryScheduleValidSince }
    : {
        mode: "interval",
        pollIntervalMinutes: settings.discoveryPollIntervalMinutes,
        activeWindowStart: settings.discoveryActiveWindowStart,
        activeWindowEnd: settings.discoveryActiveWindowEnd,
        timezone: settings.discoveryTimezone,
      };
}

export async function runDiscoveryOnce(policy: LoggingPolicy, id: string = runId(), hooks: { onSpawn?: (pid: number | undefined) => void } = {}): Promise<number> {
  const startedAt = Date.now();
  taskLine({ runId: id, level: "INFO", step: "run.start", message: "run start", policy, event: "run.started", status: "started" });
  const exitCode: number = await new Promise((resolve) => {
    const nodeDir = path.dirname(process.execPath);
    // Signals only: no --probe, no --seed. The scheduled run proposes sources; it never touches the
    // network and never enables anything.
    const child = spawn(process.execPath, ["src/ats-source-discovery.ts", "run", "--run-id", id, "--trigger", "scheduler"], {
      cwd: APP_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ""}`, SCOPE_MAINTENANCE_ADMITTED: "1" },
    });
    hooks.onSpawn?.(child.pid);
    // Subprocess stdout/stderr never touch disk raw — every chunk goes
    // through writeLogLine, which always redacts metadata before writing
    // (ADR-0033/ADR-0034), regardless of policy.redactionEnabled.
    child.stdout.on("data", (chunk: Buffer) => {
      taskLine({ runId: id, level: "INFO", step: "stdout", metadata: { line: chunk.toString() }, policy, event: "run.output", status: "info" });
    });
    child.stderr.on("data", (chunk: Buffer) => {
      taskLine({ runId: id, level: "WARN", step: "stderr", metadata: { line: chunk.toString() }, policy, event: "run.output", status: "info" });
    });
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
  taskLine({ runId: id, level: "INFO", step: "run.end", message: `run end (exit ${exitCode})`, policy, event: "run.finished", status: exitCode === 0 ? "completed" : "failed", durationMs: Date.now() - startedAt });
  return exitCode;
}

/** Opens a fresh DbDriver, runs `fn`, always closes — same open/close-per-call convention as loadSettings()/loadLoggingPolicy() above. */
async function withOccurrenceDb<T>(fn: (db: DbDriver) => Promise<T>): Promise<T> {
  const db = new DbDriver(DB_PATH);
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

async function schedulerLoop(): Promise<void> {
  const bootPolicy = await loadLoggingPolicy();
  schedulerLine(runId(), "INFO", `scheduler loop started (pid ${process.pid})`, bootPolicy, { event: "scheduler.started", status: "started" });

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // Runtime control (Task #758, ADR-0075 shape B): admission folded into the claim, in-flight accounting, resource reporting. The scheduler still
  // owns cadence, the claim row and the discovery child; discovery/enrichment semantics are untouched.
  const rc = createSchedulerRuntimeControl({ moduleKey: JOB_KEY, dbPath: DB_PATH, fenceActive: () => maintenanceFenceActive() });
  rc.start();

  const tick = async () => {
    // Database maintenance (backup/restore) in progress: touch nothing, look again shortly. The slot is not lost,
    // the next tick after the fence lifts finds the occurrence still due.
    if (maintenanceFenceActive()) {
      if (!stopped) timer = setTimeout(() => void tick(), MAINTENANCE_RECHECK_MS);
      return;
    }
    // Settings and logging policy re-read every cycle, not cached — a
    // runtime_settings edit (interval, window, enabled, log_*) takes effect
    // on the very next tick.
    const settings = await loadSettings();
    const policy = await loadLoggingPolicy();
    schedulerLog.prune(policy.retentionDays);
    taskLog.prune(policy.retentionDays);
    // Retention GC for this job's own scheduler_occurrences rows (Taiga
    // SCOPE Story #7 / Task #32) — paginated, run every tick like the log
    // pruning above; a no-op pass costs one cheap SELECT when nothing is
    // old enough to delete.
    if (settings.schedulerOccurrencesRetentionDaysAnomaly) {
      // scheduler_occurrences_retention_days missing/invalid in runtime_settings
      // (Task #32, 3rd pass) — non-silent: surface it via the normal structured
      // log path. The bad row (if any) was deleted and the owning seed re-run
      // (lib/scope-db.mjs migration v21), so the value below is the restored one,
      // not an in-memory substitute.
      schedulerLine(
        runId(),
        "ERROR",
        `scheduler_occurrences_retention_days was missing/invalid in runtime_settings and has been repaired via the owning seed migration; restored value: ${settings.schedulerOccurrencesRetentionDays}d`,
        policy,
        { event: "settings.anomaly", status: "info" },
      );
    }
    await withOccurrenceDb((db) => gcOldOccurrences(db, { jobKey: JOB_KEY, retentionDays: settings.schedulerOccurrencesRetentionDays }));
    const now = new Date();
    const timeConfig = toTimeConfig(settings);
    // A disabled job or an out-of-window instant creates no row at all —
    // `due` is not a persisted state (Taiga SCOPE Story #7 / Task #31
    // addendum, ADR-0035). Only a real execution attempt claims an
    // occurrence, via claimOccurrence below.
    // Desired state and admission come ONLY from runtime control (ADR-0075); there is no persisted-flag fallback. If admission cannot be
    // read, no new work is admitted (Task #802).
    // Orphan recovery (Task #803) then admission, through the one shared gate: a recovery that cannot be established is logged and admits nothing this tick.
    const decision = await rc.admitAfterRecovery(JOB_KEY, (e) => {
      if (e.kind === "recovered") schedulerLine(runId(), "ERROR", `recovered ${e.occurrences.length} orphaned occurrence(s): ${e.occurrences.map((o) => o.scheduledFor).join(", ")}`, policy, { event: "occurrence.recovered", status: "failed" });
      else schedulerLine(runId(), "ERROR", `orphan recovery FAILED, no new work is admitted this tick: ${e.message}`, policy, { event: "occurrence.recovery_failed", status: "failed" });
    });
    const admitted = decision?.admission === "open";
    if (admitted && isRunDue(now, timeConfig)) {
      const scheduledFor = computeCurrentOccurrenceAt(now, timeConfig).toISOString();
      const id = runId();
      // The admission check is part of the claim statement itself: a Stop/maintenance that commits first refuses the claim, one that
      // commits after it finds in-flight work that is allowed to finish.
      const admission = rc.claimAdmission();
      let claimed = !admission ? false : await withOccurrenceDb((db) => claimOccurrence(db, { jobKey: JOB_KEY, scheduledFor, runId: id, admission }));
      if (claimed && maintenanceFenceActive()) {
        // The fence rose after the check at the top of this tick: give the slot back so the drain never waits on a job that has not started.
        await withOccurrenceDb((db) => discardOccurrence(db, { jobKey: JOB_KEY, scheduledFor }));
        claimed = false;
      }
      if (claimed) {
        const token = rc.beginOccurrence(scheduledFor);
        let childPid: number | undefined;
        rc.watchAdmission();
        await rc.report().catch(() => undefined);
        try {
          const exitCode = await runDiscoveryOnce(policy, id, { onSpawn: (pid) => { childPid = pid; rc.trackChild(pid); void rc.report().catch(() => undefined); } });
          await withOccurrenceDb((db) => markFinished(db, { jobKey: JOB_KEY, scheduledFor, exitCode }));
          if (exitCode !== 0) {
            schedulerLine(runId(), "ERROR", `run FAILED (exit ${exitCode})`, policy, { event: "run.failed", status: "failed" });
          }
        } catch (err) {
          // A Discovery run failure must never take down this process
          // (and, since it runs under its own systemd unit, must never
          // touch scan, rank, or Gmail intake) — log and keep the loop
          // alive for the next tick.
          const message = (err as Error).message;
          await withOccurrenceDb((db) => markFinished(db, { jobKey: JOB_KEY, scheduledFor, exitCode: 1, errorMessage: message }));
          schedulerLine(runId(), "ERROR", `run FAILED (${message})`, policy, { event: "run.failed", status: "failed" });
        } finally {
          // The occurrence is over: its child and its in-flight accounting are released before anything is reported.
          rc.stopWatching();
          rc.releaseChild(childPid);
          rc.endOccurrence(token);
        }
      }
    }
    // Publish the settled state (idle when admitted, stopped when locked) with no DB handle kept; fenced => silent (RC-4).
    if (!maintenanceFenceActive()) await rc.settle().catch(() => undefined);
    if (stopped) return;
    const delayMs = msUntilNextRun(new Date(), timeConfig);
    timer = setTimeout(() => void tick(), delayMs);
  };

  const shutdown = async (signal: string) => {
    stopped = true;
    if (timer) clearTimeout(timer);
    void rc.stop();
    const policy = await loadLoggingPolicy();
    schedulerLine(runId(), "INFO", `scheduler loop stopped (${signal})`, policy, { event: "scheduler.stopped", status: "completed" });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // Run once immediately on start (catch-up after downtime/deploy), then
  // every subsequent tick aligns to the wall-clock boundary.
  await tick();
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  schedulerLoop().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
