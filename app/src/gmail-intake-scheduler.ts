#!/usr/bin/env node
/**
 * TypeScript/Node replacement for scripts/gmail-intake-scheduler.sh +
 * scripts/gmail-intake-run.sh. Runs src/gmail-intake.ts (`--apply`) on a
 * wall-clock-aligned cadence (e.g. every 10 minutes -> :00, :10, :20, ...;
 * every 60 minutes -> :00 of each hour) within a configured active window,
 * without depending on a shell script's executable bit (core.fileMode=false
 * in this repo silently drops +x, which previously broke the scheduler —
 * see fix(gmail-intake) history).
 *
 * Poll interval, active window, and enabled flag are read fresh from
 * PostgreSQL's runtime_settings table (lib/runtime-settings-store.ts,
 * migration v7) at the start of every cycle — a settings change (e.g.
 * widening the window, changing the interval) takes effect on the next
 * cycle with no code edit or manual restart.
 *
 * Persistence: supervised by a systemd --user unit
 * (~/.config/systemd/user/scope-gmail-intake.service, Restart=always) with
 * `loginctl enable-linger` so it survives logout AND container/host restart
 * without root. Install/repair the unit with
 * `node scripts/setup-gmail-scheduler.mjs` (idempotent, no shell script, no
 * executable bit required — systemd invokes the node binary directly).
 * Manual one-shot run: `npm run gmail-intake:scheduler` (dev/debug only —
 * dies on process exit, not supervised).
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
import { exitCodeToFailureClass, failureClassToExitCode, type FailureClass } from "./gmail-failure.ts";
import { FAILURE_FILE_ENV, createFailureChannel, readFailureDetail } from "./gmail-failure-channel.ts";

const runtimeSettingsStore: any = await import("../lib/runtime-settings-store.ts");
import * as emailIntakeLogger from "../lib/email-intake-logger.ts";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JOB = jobDef("gmail-intake");
const COMPONENT_SCHEDULER = JOB.component;
// Read per call, not at import: suites run in one process and set SCOPE_DB after this module may already be cached.
const dbPath = (): string => runtimeDatabaseTarget();
const JOB_KEY = JOB.key;
const schedulerLog = createLogger({ component: COMPONENT_SCHEDULER, service: JOB.unit, jobId: JOB_KEY });
// Upper bound for one whole intake run. The scheduler loop is sequential, so a hung
// child would otherwise leave its occurrence Running and block every later slot.
// A normal run is seconds to a few minutes; 15 min is generous and still ends a hang.
export const INTAKE_CHILD_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 5_000;

interface Settings {
  mode: "interval" | "daily";
  pollIntervalMinutes: number;
  dailyTime: string | null;
  timezone: string | null;
  intakeScheduleValidSince: string | null;
  activeWindowStart: string;
  activeWindowEnd: string;
  schedulerOccurrencesRetentionDays: number;
  schedulerOccurrencesRetentionDaysAnomaly: boolean;
  schedulerOccurrencesRetentionDaysRepaired: boolean;
}

async function loadSettings(): Promise<Settings> {
  const driver = new DbDriver(dbPath());
  try {
    return await runtimeSettingsStore.getRuntimeSettingsAsync(driver);
  } finally {
    await driver.close();
  }
}

async function loadLoggingPolicy(): Promise<LoggingPolicy> {
  const db = new DbDriver(dbPath());
  try {
    return await readLoggingPolicy(db);
  } finally {
    await db.close();
  }
}

function schedulerLine(id: string, level: "INFO" | "ERROR", message: string, policy: LoggingPolicy, extra: Pick<WriteLogLineInput, "event" | "status"> = {}): void {
  schedulerLog.write({ runId: id, level, message, policy, ...extra });
}

function toTimeConfig(settings: Settings): SchedulerTimeConfig {
  return settings.mode === "daily"
    ? { mode: "daily", dailyTime: settings.dailyTime as string, timezone: settings.timezone, validSince: settings.intakeScheduleValidSince }
    : {
        mode: "interval",
        pollIntervalMinutes: settings.pollIntervalMinutes,
        activeWindowStart: settings.activeWindowStart,
        activeWindowEnd: settings.activeWindowEnd,
        timezone: settings.timezone,
      };
}

/** Opens a fresh DbDriver, runs `fn`, always closes — same open/close-per-call convention as loadLoggingPolicy() above. */
async function withOccurrenceDb<T>(fn: (db: DbDriver) => Promise<T>): Promise<T> {
  const db = new DbDriver(dbPath());
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

export interface IntakeRunResult {
  exitCode: number;
  /** Class from the exit code (authoritative) + the cause the child reported on the failure channel; absent on exit 0. */
  failure?: { class: FailureClass; message: string };
}

/** Child command; overridable only so a test can run a stub child instead of the real intake. */
export interface IntakeCommand {
  bin: string;
  args: string[];
  /** Extra environment for the intake child only; never mutates the scheduler process. */
  env?: Record<string, string>;
}

export async function runIntakeOnce(
  policy: LoggingPolicy,
  runId: string = emailIntakeLogger.generateRunId(),
  command?: IntakeCommand,
  timeoutMs: number = INTAKE_CHILD_TIMEOUT_MS,
  hooks: { onSpawn?: (pid: number | undefined) => void } = {},
): Promise<IntakeRunResult> {
  emailIntakeLogger.logEvent({ runId, level: "INFO", step: "job.start", message: "run start", policy });
  const channel = createFailureChannel();
  let timedOut = false;
  let signal: NodeJS.Signals | null = null;
  const exitCode: number = await new Promise((resolve) => {
    // tsxBin is a `#!/usr/bin/env node` shebang script, so it needs `node` on
    // PATH. Under systemd --user the PATH is minimal and doesn't include
    // nvm's node dir, so prepend the dir of the node binary actually running
    // this process (matches whatever nvm version launched the scheduler).
    const tsxBin = path.join(APP_ROOT, "node_modules", ".bin", "tsx");
    const nodeDir = path.dirname(process.execPath);
    const child = spawn(command?.bin ?? tsxBin, command?.args ?? ["src/gmail-intake.ts", "--apply"], {
      cwd: APP_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group, so the watchdog can end the tsx wrapper AND the node child it spawned.
      detached: true,
      env: { ...process.env, ...(command?.env ?? {}), PATH: `${nodeDir}:${process.env.PATH ?? ""}`, EMAIL_INTAKE_RUN_ID: runId, [FAILURE_FILE_ENV]: channel.file, SCOPE_MAINTENANCE_ADMITTED: "1" },
    });
    hooks.onSpawn?.(child.pid);
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    const watchdog = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutMs);
    // Subprocess stdout/stderr never touch disk raw — every chunk goes
    // through logEvent -> the shared writeLogLine, which always redacts
    // metadata before writing (ADR-0033/ADR-0034), regardless of
    // policy.redactionEnabled.
    child.stdout.on("data", (chunk: Buffer) => {
      emailIntakeLogger.logEvent({ runId, level: "INFO", step: "stdout", metadata: { line: chunk.toString() }, policy });
    });
    child.stderr.on("data", (chunk: Buffer) => {
      emailIntakeLogger.logEvent({ runId, level: "WARN", step: "stderr", metadata: { line: chunk.toString() }, policy });
    });
    child.on("close", (code, sig) => {
      clearTimeout(watchdog);
      signal = sig;
      resolve(code ?? 1);
    });
    child.on("error", () => {
      clearTimeout(watchdog);
      resolve(1);
    });
  });
  emailIntakeLogger.logEvent({ runId, level: "INFO", step: "job.finish", message: `run end (exit ${exitCode})`, policy });
  let failure: IntakeRunResult["failure"];
  if (timedOut) {
    // The scheduler ended the run, so the class is the scheduler's own finding, not the child's exit code.
    channel.cleanup();
    const seconds = Math.round(timeoutMs / 1000);
    return { exitCode: failureClassToExitCode("timeout"), failure: { class: "timeout", message: `gmail-intake did not finish within ${seconds}s and was terminated` } };
  }
  if (exitCode !== 0) {
    // Class is authoritative from the exit code; the channel only supplies the
    // original cause text. With no channel output, the message is a short
    // generic text naming the exit code — never fabricated cause text.
    const detail = readFailureDetail(channel.file);
    failure = { class: exitCodeToFailureClass(exitCode), message: detail?.message ?? (signal ? `gmail-intake was terminated by signal ${signal}` : `gmail-intake exited with code ${exitCode}`) };
  }
  channel.cleanup();
  return { exitCode, failure };
}

/**
 * Runs the intake child for an occurrence this process just claimed and
 * records the outcome — the single place that writes the terminal state
 * (status, exit code, failure class, original cause) of a run.
 */
export async function executeClaimedOccurrence(policy: LoggingPolicy, runId: string, scheduledFor: string, command?: IntakeCommand, timeoutMs?: number, hooks: { onSpawn?: (pid: number | undefined) => void } = {}): Promise<void> {
  try {
    // A claimed occurrence is in-flight work: Stop blocks the NEXT claim, never a run already claimed (ADR-0075), so the child makes no
    // second desired-state decision.
    const { exitCode, failure } = await runIntakeOnce(policy, runId, command, timeoutMs, hooks);
    await withOccurrenceDb((db) =>
      markFinished(db, { jobKey: JOB_KEY, scheduledFor, exitCode, failureClass: failure?.class ?? null, errorMessage: failure?.message ?? null }),
    );
    if (exitCode !== 0) {
      schedulerLine(emailIntakeLogger.generateRunId(), "ERROR", `run FAILED (exit ${exitCode})`, policy, { event: "run.failed", status: "failed" });
    }
  } catch (err) {
    const message = (err as Error).message;
    await withOccurrenceDb((db) => markFinished(db, { jobKey: JOB_KEY, scheduledFor, exitCode: 1, failureClass: "unknown", errorMessage: message }));
    schedulerLine(emailIntakeLogger.generateRunId(), "ERROR", `run FAILED (${message})`, policy, { event: "run.failed", status: "failed" });
  }
}

async function schedulerLoop(): Promise<void> {
  const bootPolicy = await loadLoggingPolicy();
  schedulerLine(emailIntakeLogger.generateRunId(), "INFO", `scheduler loop started (pid ${process.pid})`, bootPolicy, { event: "scheduler.started", status: "started" });

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // Runtime control (Task #756, ADR-0075 shape B): the same shared occurrence-scheduler pattern as Ranking (#755). The scheduler keeps its cadence,
  // its claim row and the intake child; Gmail/OAuth semantics, parsing, dedup and intake behavior are untouched. The Gmail session lives in the
  // child process, so the child is the owned resource and it ends with the run.
  const rc = createSchedulerRuntimeControl({ moduleKey: JOB_KEY, dbPath: dbPath(), fenceActive: () => maintenanceFenceActive() });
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
    emailIntakeLogger.pruneOldLogs(new Date(), policy.retentionDays);
    emailIntakeLogger.pruneAuditLogs(new Date(), policy.retentionDays);
    schedulerLog.prune(policy.retentionDays);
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
        emailIntakeLogger.generateRunId?.() ?? String(Date.now()),
        "ERROR",
        `scheduler_occurrences_retention_days was missing/invalid in runtime_settings and has been repaired via the owning seed migration; restored value: ${settings.schedulerOccurrencesRetentionDays}d`,
        policy,
      );
    }
    await withOccurrenceDb((db) => gcOldOccurrences(db, { jobKey: JOB_KEY, retentionDays: settings.schedulerOccurrencesRetentionDays }));
    const now = new Date();
    const timeConfig = toTimeConfig(settings);
    // A disabled job or an out-of-window instant creates no row at all —
    // `due` is not a persisted state (Taiga SCOPE Story #7 / Task #31
    // addendum, ADR-0035). Only a real execution attempt claims an
    // occurrence, via claimOccurrence below — replacing the old
    // single-cell email_intake_run_* state in runtime_settings, which
    // could never represent "due, never started" (REP-0037's gap) any more
    // honestly than a missing row does.
    // Desired state and admission come ONLY from runtime control (ADR-0075); there is no persisted-flag fallback. If admission cannot be
    // read, no new work is admitted (Task #802).
    // Orphan recovery (Task #803) then admission, through the one shared gate: a recovery that cannot be established is logged and admits nothing this tick.
    const decision = await rc.admitAfterRecovery(JOB_KEY, (e) => {
      if (e.kind === "recovered") schedulerLine(emailIntakeLogger.generateRunId(), "ERROR", `recovered ${e.occurrences.length} orphaned occurrence(s): ${e.occurrences.map((o) => o.scheduledFor).join(", ")}`, policy, { event: "occurrence.recovered", status: "failed" });
      else schedulerLine(emailIntakeLogger.generateRunId(), "ERROR", `orphan recovery FAILED, no new work is admitted this tick: ${e.message}`, policy, { event: "occurrence.recovery_failed", status: "failed" });
    });
    const admitted = decision?.admission === "open";
    if (admitted && isRunDue(now, timeConfig)) {
      const scheduledFor = computeCurrentOccurrenceAt(now, timeConfig).toISOString();
      const id = emailIntakeLogger.generateRunId();
      // Admission is part of the claim statement: a Stop/maintenance that commits first refuses it; one that commits after finds in-flight work.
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
          await executeClaimedOccurrence(policy, id, scheduledFor, undefined, undefined, { onSpawn: (pid) => { childPid = pid; rc.trackChild(pid); void rc.report().catch(() => undefined); } });
        } finally {
          // The occurrence is over: its child (and the Gmail session inside it) and the in-flight accounting are released before reporting.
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
    schedulerLine(emailIntakeLogger.generateRunId(), "INFO", `scheduler loop stopped (${signal})`, policy, { event: "scheduler.stopped", status: "completed" });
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
