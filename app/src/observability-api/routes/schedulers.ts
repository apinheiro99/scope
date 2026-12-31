// routes/schedulers.ts — Task #238: scheduler configuration + best-effort
// last-observed-execution signal. Configuration (scheduler_jobs, as of Taiga
// SCOPE Story #7 / Task #29) and observation (log tail) are always reported
// as separate fields — never merged into an inferred "healthy".
//
// Story "Make operational schedules configurable and reflected in
// Dashboard" (Taiga #349) added the write path: PATCH /schedulers/:name.
// Writes go through the same scheduler_jobs row every scheduler already
// re-reads fresh at the start of every tick (scan-scheduler.ts, rank-
// scheduler.ts, discovery-scheduler.ts, gmail-intake-scheduler.ts, via
// getRuntimeSettings()'s scheduler_jobs-backed fields) — there is no
// separate "scheduler config" to keep in sync and no restart required.
import { readGmailAccess, type GmailAccess } from "../../gmail-access.ts";
import { readFilingStatus, type FilingStatus } from "../../gmail-filing.ts";
import { logAdmissionRefused } from "../../maintenance/oplog.ts";
import type { FastifyInstance } from "fastify";
import { getRuntimeSettingsAsync, setSchedulerJobSchedule } from "../../../lib/runtime-settings-store.ts";
import { getDriver, withDriverWriteRetry } from "../db.ts";
import { getLatestOccurrenceAsync, type OccurrenceRow } from "../../lib/read/scheduler-occurrences.ts";
import { JOB_KEYS, jobDef, type JobKey } from "../../lib/pipeline-registry.ts";
import { readFence } from "../../maintenance/state.ts";
import { systemTimestamp } from "../../system-time.ts";

type SchedulerName = JobKey;
const SCHEDULERS: SchedulerName[] = [...JOB_KEYS];

// Task #516/#517 (ADR-0029): additive `occurrence` field, read-only, sourced
// from the `scheduler_occurrences` table (migration v16, Taiga #515). This
// is the real occurrence-evidence contract posted to Task #516 — Health's
// freshness/trust rule (Task #517) consumes `occurrence.evidenceState` +
// `occurrence.latest.status` as its only source: the last-run time, failure flag and
// error excerpt are read from `occurrence.latest` (startedAt/finishedAt/status/errorMessage). No writer
// exists yet (#449-#453) so `scheduler_occurrences` is empty in production
// today — every entry honestly reports `evidenceState: 'no_evidence'` until
// then, per REP-0040. A DB read failure here is a real error (propagates to
// a 500), never silently reported as `no_evidence`.
function occurrencePayload(row: OccurrenceRow | null) {
  return {
    evaluatedAt: new Date().toISOString(),
    latest: row
      ? {
          scheduledFor: row.scheduled_for,
          expectedBy: row.expected_by,
          status: row.status,
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          durationMs: row.duration_ms,
          runId: row.run_id,
          exitCode: row.exit_code,
          errorMessage: row.error_message,
          // Structured failure class (Story #41; contract in src/gmail-failure.ts), NULL unless the run failed and reported one.
          failureClass: row.failure_class,
          logRef: row.log_ref,
          updatedAt: row.updated_at,
        }
      : null,
    evidenceState: row ? ("ok" as const) : ("no_evidence" as const),
  };
}

function schedulerConfig(name: SchedulerName, s: Awaited<ReturnType<typeof getRuntimeSettingsAsync>>) {
  switch (name) {
    case "gmail-intake":
      return {
        enabled: s.intakeEnabled,
        desiredChangedAt: s.intakeDesiredChangedAt,
        mode: s.mode,
        pollIntervalMinutes: s.pollIntervalMinutes,
        dailyTime: s.dailyTime,
        activeWindowStart: s.activeWindowStart,
        activeWindowEnd: s.activeWindowEnd,
      };
    case "scan":
      return {
        enabled: s.scanEnabled,
        desiredChangedAt: s.scanDesiredChangedAt,
        mode: s.scanMode,
        pollIntervalMinutes: s.scanPollIntervalMinutes,
        dailyTime: s.scanDailyTime,
        activeWindowStart: s.scanActiveWindowStart,
        activeWindowEnd: s.scanActiveWindowEnd,
      };
    case "rank":
      return {
        enabled: s.rankEnabled,
        desiredChangedAt: s.rankDesiredChangedAt,
        mode: s.rankMode,
        pollIntervalMinutes: s.rankPollIntervalMinutes,
        dailyTime: s.rankDailyTime,
        activeWindowStart: s.rankActiveWindowStart,
        activeWindowEnd: s.rankActiveWindowEnd,
      };
    case "discovery":
      return {
        enabled: s.discoveryEnabled,
        desiredChangedAt: s.discoveryDesiredChangedAt,
        mode: s.discoveryMode,
        pollIntervalMinutes: s.discoveryPollIntervalMinutes,
        dailyTime: s.discoveryDailyTime,
        activeWindowStart: s.discoveryActiveWindowStart,
        activeWindowEnd: s.discoveryActiveWindowEnd,
      };
  }
}

/**
 * Bootstrap-owned-setting repair status for `scheduler_occurrences_retention_days`
 * (Taiga SCOPE Story #7 / Task #32, 3rd pass) — non-silent repair means an
 * operator can see, through the same API the Dashboard already reads, that
 * the value in use was substituted after an anomaly, not just log it. No new
 * screen: this is an additive field on the existing schedulers payload.
 */
function retentionSettingPayload(s: Awaited<ReturnType<typeof getRuntimeSettingsAsync>>) {
  return {
    days: s.schedulerOccurrencesRetentionDays,
    anomalyDetected: s.schedulerOccurrencesRetentionDaysAnomaly,
    repaired: s.schedulerOccurrencesRetentionDaysRepaired,
  };
}

// SchedulerName -> setSchedulerJobSchedule()'s schedulerName param, from the
// pipeline registry (src/lib/pipeline-registry.ts). "database-freshness"
// deliberately has no entry here: it has no scheduler_jobs row and is never
// writable.
const SCHEDULER_SETTINGS_NAME = Object.fromEntries(JOB_KEYS.map((k) => [k, jobDef(k).settingsName])) as Record<SchedulerName, ReturnType<typeof jobDef>["settingsName"]>;

type SchedulerPatchBody = {
  enabled?: boolean;
  mode?: "daily" | "interval";
  dailyTime?: string; // "HH:MM", daily mode only
  windowStart?: string; // "HH:MM", interval mode only
  windowEnd?: string; // "HH:MM", interval mode only
  cadenceMinutes?: number; // interval mode only
};

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function validatePatch(body: SchedulerPatchBody): string | null {
  if (body.mode !== undefined && body.mode !== "daily" && body.mode !== "interval") {
    return "mode must be 'daily' or 'interval' — advanced/cron scheduling is not wired yet";
  }
  if (body.mode === "daily") {
    if (!body.dailyTime || !HHMM_RE.test(body.dailyTime)) {
      return "dailyTime must be a valid HH:MM";
    }
  }
  if (body.mode === "interval") {
    if (!body.windowStart || !HHMM_RE.test(body.windowStart)) return "windowStart must be a valid HH:MM";
    if (!body.windowEnd || !HHMM_RE.test(body.windowEnd)) return "windowEnd must be a valid HH:MM";
    if (body.windowStart >= body.windowEnd) return "windowStart must be earlier than windowEnd (overnight windows are not supported)";
    if (!Number.isFinite(body.cadenceMinutes) || (body.cadenceMinutes as number) <= 0) {
      return "cadenceMinutes must be a positive number";
    }
    if ((body.cadenceMinutes as number) >= 1440) {
      return "cadenceMinutes must be under 1440 in interval mode — use daily mode for a once-a-day run";
    }
  }
  return null;
}

/**
 * When the Gmail credential in SecretStore was last written (Story #43) and what it allows —
 * metadata only, never the value. Health/Dashboard compare it with the latest
 * occurrence: an auth failure that started BEFORE a renewal is no longer
 * evidence of the current state (same pattern as ADR-0039's desiredChangedAt).
 * `filing` is the last result of moving finished mail into the "Scope" labels.
 * Only the gmail-intake job has them; others get no field. A read
 * failure propagates (honest 500), never a silent null.
 */
async function gmailPayload(name: SchedulerName): Promise<{ credential: GmailAccess; filing: FilingStatus | null } | Record<string, never>> {
  if (name !== "gmail-intake") return {};
  const [credential, filing] = await Promise.all([readGmailAccess(getDriver()), readFilingStatus(getDriver())]);
  return { credential, filing };
}

/** The /schedulers read model, shared by the route and the screen snapshots (one reader, no copy). */
export async function readSchedulersPayload() {
  const settings = await getRuntimeSettingsAsync(getDriver());
  const items = await Promise.all(
    SCHEDULERS.map(async (name) => {
      const occurrence = await getLatestOccurrenceAsync(getDriver(), name);
      // Uniform across all four jobs as of Taiga SCOPE Story #7 / Task #31 (ADR-0035): scheduler_occurrences is the
      // single evidence source for every scheduled job.
      return {
        name,
        configured: schedulerConfig(name, settings),
        occurrence: occurrencePayload(occurrence),
        ...(await gmailPayload(name)),
      };
    }),
  );
  return { schedulers: items, schedulerOccurrencesRetention: retentionSettingPayload(settings), asOf: systemTimestamp() };
}

export async function schedulersRoutes(app: FastifyInstance) {
  app.get("/schedulers", async () => ({ status: "ok", data: await readSchedulersPayload() }));

  app.patch<{ Params: { name: string }; Body: SchedulerPatchBody }>("/schedulers/:name", async (req, reply) => {
    const name = req.params.name as SchedulerName;
    if (!SCHEDULERS.includes(name)) {
      reply.code(404);
      return { status: "error", reason: `unknown scheduler '${req.params.name}' — database-freshness has no scheduler_jobs row and is not editable` };
    }
    const body = req.body ?? {};
    const error = validatePatch(body);
    if (error) {
      reply.code(400);
      return { status: "error", reason: error };
    }

    // A backup/restore holds the database still: scheduler configuration is not written until it finishes.
    const fence = readFence();
    if (fence.active) {
      logAdmissionRefused(fence.lock, `PATCH /schedulers/${name}`);
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }

    const settingsName = SCHEDULER_SETTINGS_NAME[name];

    // Writes to scheduler_jobs can legitimately race a scheduler's own
    // read/write cycle on the same PostgreSQL file (rollback-journal mode, no
    // of this handler let database contention (or any other write failure) escape
    // as an unhandled exception, which Fastify turns into a 500 the client
    // sees as a bare "HTTP 500" with no actionable reason. Wrapping the
    // write in try/catch guarantees the client always gets a real { status:
    // "error", reason } body it can show the user instead of a silent/opaque
    // failure — this was the root cause behind a save appearing to succeed
    // in the UI while a concurrent 500 left the config unchanged.
    //
    // withWriteRetry additionally covers the case where the *cached*
    // connection itself went stale/read-only (a process restart elsewhere
    // touching PostgreSQL) — it drops and reopens the connection once
    // and retries the whole write, rather than surfacing database read-only to
    // the client on a connection this process could have recovered itself.
    try {
      await withDriverWriteRetry((db) => {
        const patch: { enabled?: boolean; mode?: "daily" | "interval"; pollIntervalMinutes?: number; dailyTime?: string; activeWindowStart?: string; activeWindowEnd?: string } = {};
        if (body.enabled !== undefined) patch.enabled = body.enabled;
        // Writes the real `mode`/`daily_time` columns (migration v19) —
        // ADR-0035, Taiga SCOPE Story #7 / Task #31. No simulated
        // "daily-as-a-1440-minute-interval" mapping.
        if (body.mode === "daily") {
          patch.mode = "daily";
          patch.dailyTime = body.dailyTime as string;
        } else if (body.mode === "interval") {
          patch.mode = "interval";
          patch.activeWindowStart = body.windowStart as string;
          patch.activeWindowEnd = body.windowEnd as string;
          patch.pollIntervalMinutes = body.cadenceMinutes as number;
        }
        return setSchedulerJobSchedule(db, settingsName, patch);
      });
    } catch (err) {
      reply.code(500);
      return {
        status: "error",
        reason: `failed to persist schedule: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let settings: Awaited<ReturnType<typeof getRuntimeSettingsAsync>>;
    let occurrence: OccurrenceRow | null;
    try {
      settings = await getRuntimeSettingsAsync(getDriver());
      occurrence = await getLatestOccurrenceAsync(getDriver(), name);
    } catch (err) {
      // The write above already succeeded (scheduler_jobs is durably
      // updated) — a failure here is only in reading back the response
      // body, but must still surface as an honest error envelope, never an
      // opaque Fastify 500.
      reply.code(500);
      return {
        status: "error",
        reason: `schedule saved, but failed to read back the current state: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return {
      status: "ok",
      data: {
        name,
        configured: schedulerConfig(name, settings),
        appliesOn: "next scheduler tick — settings and runtime-control desired state are re-read fresh at the start of every cycle, no restart or reload needed",
      },
    };
  });

  app.get<{ Params: { name: string } }>("/schedulers/:name", async (req, reply) => {
    const name = req.params.name as SchedulerName;
    if (!SCHEDULERS.includes(name)) {
      reply.code(404);
      return { status: "error", reason: `unknown scheduler '${req.params.name}'` };
    }
    const settings = await getRuntimeSettingsAsync(getDriver());
    const occurrence = await getLatestOccurrenceAsync(getDriver(), name);
    return {
      status: "ok",
      data: {
        name,
        configured: schedulerConfig(name, settings),
        occurrence: occurrencePayload(occurrence),
        ...(await gmailPayload(name)),
        schedulerOccurrencesRetention: retentionSettingPayload(settings),
      },
    };
  });
}
