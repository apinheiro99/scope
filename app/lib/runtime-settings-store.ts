import type { DbDriver } from "../src/db/driver.ts";
// @ts-expect-error no .d.ts for this pre-existing .mjs clock port
import { systemClock } from "./clock-port.mjs";
import { RUNTIME_SETTING_SEEDS } from "../src/db/runtime-setting-seeds.ts";
import { JOBS, type JobDef, type JobKey } from "../src/lib/pipeline-registry.ts";

export interface ClockPort { nowIso(): string; }

const DEFAULTS: Record<string, string> = {
  email_lookback_days: "7",
  concurrency: "5",
};

const SCHEDULER_JOB_KEYS = Object.fromEntries(
  JOBS.map((j) => [j.settingsName, j.key]),
) as Record<JobDef["settingsName"], JobKey>;

interface SchedulerJobRow {
  job_key: string;
  enabled: number;
  mode: string;
  poll_interval_minutes: number;
  daily_time: string | null;
  active_window_start: string;
  active_window_end: string;
  timezone: string | null;
  desired_changed_at: string | null;
  updated_at: string;
}

function scheduleValidSince(j: SchedulerJobRow): string | null {
  const times = [j.desired_changed_at, j.updated_at].filter(
    (t): t is string => typeof t === "string" && !Number.isNaN(Date.parse(t)),
  );
  return times.length === 2
    ? new Date(Math.max(...times.map((t) => Date.parse(t)))).toISOString()
    : null;
}

export function isValidBackupTime(raw: unknown): raw is string {
  return typeof raw === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw);
}

export function isValidBackupRetention(raw: unknown): boolean {
  const n = Number(raw);
  return raw !== undefined && raw !== null && raw !== "" &&
    Number.isInteger(n) && n >= 1 && n <= 365;
}

export interface RepairResult {
  anomaly: boolean;
  repaired: boolean;
}

export interface BackupSettings {
  autoEnabled: boolean;
  dailyTime: string;
  retentionDays: number;
  repairedKeys: string[];
}

export interface BackupSettingsPatch {
  autoEnabled?: boolean;
  dailyTime?: string;
  retentionDays?: number;
}

export function validateBackupSettingsPatch(patch: BackupSettingsPatch): string | null {
  if (patch.dailyTime !== undefined && !isValidBackupTime(patch.dailyTime)) {
    return "dailyTime must be HH:MM";
  }
  if (patch.retentionDays !== undefined && !isValidBackupRetention(patch.retentionDays)) {
    return "retentionDays must be an integer from 1 to 365";
  }
  return null;
}

export interface SchedulerJobPatch {
  enabled?: boolean;
  mode?: "interval" | "daily";
  pollIntervalMinutes?: number;
  dailyTime?: string | null;
  activeWindowStart?: string;
  activeWindowEnd?: string;
}

async function getSchedulerJobSettingsAsync(driver: DbDriver) {
  const rows = await driver.query<SchedulerJobRow>(
    `SELECT j.job_key, CASE WHEN m.desired = 'on' THEN 1 ELSE 0 END AS enabled,
            j.mode, j.poll_interval_minutes, j.daily_time,
            j.active_window_start, j.active_window_end, j.timezone,
            m.desired_changed_at, j.updated_at
       FROM scheduler_jobs j
       JOIN runtime_modules m ON m.module_key = j.job_key
      WHERE j.job_key IN (?, ?, ?, ?)`,
    [
      SCHEDULER_JOB_KEYS.intake,
      SCHEDULER_JOB_KEYS.scan,
      SCHEDULER_JOB_KEYS.rank,
      SCHEDULER_JOB_KEYS.discovery,
    ],
  );
  const byKey = new Map(rows.map((r) => [r.job_key, r]));
  const missing = Object.values(SCHEDULER_JOB_KEYS).filter((k) => !byKey.has(k));
  if (missing.length > 0) {
    throw new Error(
      `scheduler runtime state unavailable: missing scheduler_jobs/runtime_modules row for ${missing.join(", ")}`,
    );
  }
  const get = (jobKey: JobKey) => byKey.get(jobKey)!;
  return {
    intake: get(SCHEDULER_JOB_KEYS.intake),
    scan: get(SCHEDULER_JOB_KEYS.scan),
    rank: get(SCHEDULER_JOB_KEYS.rank),
    discovery: get(SCHEDULER_JOB_KEYS.discovery),
  };
}

async function readSchedulerRetentionAsync(
  driver: DbDriver,
): Promise<{ value: string; anomaly: boolean; repaired: boolean }> {
  const rows = await driver.query<{ value: string }>(
    "SELECT value FROM runtime_settings WHERE key = ?",
    ["scheduler_occurrences_retention_days"],
  );
  const raw = rows[0]?.value;
  if (raw !== undefined && Number.isFinite(Number(raw)) && Number(raw) > 0) {
    return { value: raw, anomaly: false, repaired: false };
  }
  const value = RUNTIME_SETTING_SEEDS.scheduler_occurrences_retention_days;
  await driver.exec(
    `INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ["scheduler_occurrences_retention_days", value, new Date().toISOString()],
  );
  return { value, anomaly: true, repaired: true };
}

export async function getRuntimeSettingsAsync(driver: DbDriver) {
  const rows = await driver.query<{ key: string; value: string }>(
    "SELECT key, value FROM runtime_settings",
  );
  const raw: Record<string, string> = { ...DEFAULTS };
  for (const r of rows) raw[r.key] = r.value;
  const jobs = await getSchedulerJobSettingsAsync(driver);
  const retention = await readSchedulerRetentionAsync(driver);
  return {
    intakeEnabled: !!jobs.intake.enabled,
    intakeDesiredChangedAt: jobs.intake.desired_changed_at,
    intakeScheduleValidSince: scheduleValidSince(jobs.intake),
    mode: jobs.intake.mode,
    pollIntervalMinutes: Number(jobs.intake.poll_interval_minutes),
    dailyTime: jobs.intake.daily_time,
    timezone: jobs.intake.timezone,
    emailLookbackDays: Number(raw.email_lookback_days),
    schedulerOccurrencesRetentionDays: Number(retention.value),
    schedulerOccurrencesRetentionDaysAnomaly: retention.anomaly,
    schedulerOccurrencesRetentionDaysRepaired: retention.repaired,
    concurrency: Number(raw.concurrency),
    activeWindowStart: jobs.intake.active_window_start,
    activeWindowEnd: jobs.intake.active_window_end,

    scanEnabled: !!jobs.scan.enabled,
    scanDesiredChangedAt: jobs.scan.desired_changed_at,
    scanScheduleValidSince: scheduleValidSince(jobs.scan),
    scanMode: jobs.scan.mode,
    scanPollIntervalMinutes: Number(jobs.scan.poll_interval_minutes),
    scanDailyTime: jobs.scan.daily_time,
    scanTimezone: jobs.scan.timezone,
    scanActiveWindowStart: jobs.scan.active_window_start,
    scanActiveWindowEnd: jobs.scan.active_window_end,

    rankEnabled: !!jobs.rank.enabled,
    rankDesiredChangedAt: jobs.rank.desired_changed_at,
    rankScheduleValidSince: scheduleValidSince(jobs.rank),
    rankMode: jobs.rank.mode,
    rankPollIntervalMinutes: Number(jobs.rank.poll_interval_minutes),
    rankDailyTime: jobs.rank.daily_time,
    rankTimezone: jobs.rank.timezone,
    rankActiveWindowStart: jobs.rank.active_window_start,
    rankActiveWindowEnd: jobs.rank.active_window_end,

    discoveryEnabled: !!jobs.discovery.enabled,
    discoveryDesiredChangedAt: jobs.discovery.desired_changed_at,
    discoveryScheduleValidSince: scheduleValidSince(jobs.discovery),
    discoveryMode: jobs.discovery.mode,
    discoveryPollIntervalMinutes: Number(jobs.discovery.poll_interval_minutes),
    discoveryDailyTime: jobs.discovery.daily_time,
    discoveryTimezone: jobs.discovery.timezone,
    discoveryActiveWindowStart: jobs.discovery.active_window_start,
    discoveryActiveWindowEnd: jobs.discovery.active_window_end,
  };
}

async function applySchedulerJobScheduleAsync(
  driver: DbDriver,
  schedulerName: keyof typeof SCHEDULER_JOB_KEYS,
  patch: SchedulerJobPatch,
  clock: ClockPort,
): Promise<void> {
  const jobKey = SCHEDULER_JOB_KEYS[schedulerName];
  const ts = clock.nowIso();
  const jobs = await getSchedulerJobSettingsAsync(driver);
  const current = jobs[schedulerName];
  const next = {
    mode: patch.mode ?? current.mode,
    poll_interval_minutes: patch.pollIntervalMinutes ?? current.poll_interval_minutes,
    daily_time: patch.dailyTime !== undefined ? patch.dailyTime : current.daily_time,
    active_window_start: patch.activeWindowStart ?? current.active_window_start,
    active_window_end: patch.activeWindowEnd ?? current.active_window_end,
  };

  if (patch.enabled !== undefined) {
    const rows = await driver.query<{ desired: "on" | "off"; desired_source: string }>(
      "SELECT desired, desired_source FROM runtime_modules WHERE module_key = ?",
      [jobKey],
    );
    if (!rows[0]) throw new Error(`runtime-control module '${jobKey}' is not registered`);
    const desired = patch.enabled ? "on" : "off";
    if (rows[0].desired !== desired || rows[0].desired_source !== "operator") {
      await driver.exec(
        "UPDATE runtime_modules SET desired = ?, desired_source = 'operator', desired_changed_at = ? WHERE module_key = ?",
        [desired, ts, jobKey],
      );
    }
  }

  const scheduleChanged =
    next.mode !== current.mode ||
    next.poll_interval_minutes !== current.poll_interval_minutes ||
    next.daily_time !== current.daily_time ||
    next.active_window_start !== current.active_window_start ||
    next.active_window_end !== current.active_window_end;
  if (scheduleChanged) {
    await driver.exec(
      `UPDATE scheduler_jobs SET mode = ?, poll_interval_minutes = ?, daily_time = ?,
         active_window_start = ?, active_window_end = ?, updated_at = ? WHERE job_key = ?`,
      [
        next.mode,
        next.poll_interval_minutes,
        next.daily_time,
        next.active_window_start,
        next.active_window_end,
        ts,
        jobKey,
      ],
    );
  }
}

export async function setSchedulerJobSchedule(
  driver: DbDriver,
  schedulerName: keyof typeof SCHEDULER_JOB_KEYS,
  patch: SchedulerJobPatch,
  clock: ClockPort = systemClock,
): Promise<void> {
  await driver.transaction((tx) =>
    applySchedulerJobScheduleAsync(tx, schedulerName, patch, clock)
  );
}

export async function readRuntimeSettingRowsAsync(
  driver: DbDriver,
  keys: readonly string[],
): Promise<{ key: string; value: string }[]> {
  if (keys.length === 0) return [];
  return driver.query<{ key: string; value: string }>(
    `SELECT key, value FROM runtime_settings WHERE key IN (${keys.map(() => "?").join(",")})`,
    [...keys],
  );
}

export async function upsertRuntimeSettingRowsAsync(
  driver: DbDriver,
  entries: Record<string, string>,
  updatedAt: string,
): Promise<void> {
  await driver.transaction(async (tx) => {
    for (const [key, value] of Object.entries(entries)) {
      await tx.exec(
        `INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [key, value, updatedAt],
      );
    }
  });
}

export async function getBackupSettingsAsync(driver: DbDriver): Promise<BackupSettings> {
  const keys = [
    "backup_auto_enabled",
    "backup_daily_time",
    "backup_retention_days",
  ] as const;
  const rows = await readRuntimeSettingRowsAsync(driver, keys);
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const valid = (key: typeof keys[number], value: string | undefined): boolean => {
    if (key === "backup_auto_enabled") return value === "0" || value === "1";
    if (key === "backup_daily_time") return value !== undefined && isValidBackupTime(value);
    return value !== undefined && isValidBackupRetention(value);
  };
  const repairedKeys = keys.filter((key) => !valid(key, byKey.get(key)));
  if (repairedKeys.length > 0) {
    const now = new Date().toISOString();
    for (const key of repairedKeys) byKey.set(key, RUNTIME_SETTING_SEEDS[key]);
    await upsertRuntimeSettingRowsAsync(
      driver,
      Object.fromEntries(repairedKeys.map((key) => [key, RUNTIME_SETTING_SEEDS[key]])),
      now,
    );
  }
  return {
    autoEnabled: byKey.get("backup_auto_enabled") === "1",
    dailyTime: byKey.get("backup_daily_time") ?? RUNTIME_SETTING_SEEDS.backup_daily_time,
    retentionDays: Number(
      byKey.get("backup_retention_days") ?? RUNTIME_SETTING_SEEDS.backup_retention_days
    ),
    repairedKeys: [...repairedKeys],
  };
}

export async function setBackupSettingsAsync(
  driver: DbDriver,
  patch: BackupSettingsPatch,
  now = new Date().toISOString(),
): Promise<void> {
  const problem = validateBackupSettingsPatch(patch);
  if (problem) throw new Error(problem);
  const entries: Record<string, string> = {};
  if (patch.autoEnabled !== undefined) entries.backup_auto_enabled = patch.autoEnabled ? "1" : "0";
  if (patch.dailyTime !== undefined) entries.backup_daily_time = patch.dailyTime;
  if (patch.retentionDays !== undefined) entries.backup_retention_days = String(patch.retentionDays);
  await upsertRuntimeSettingRowsAsync(driver, entries, now);
}
