// lib/scheduler-time.ts — canonical scheduler-time module (Taiga SCOPE
// Story #7 / Task #30, ADR-0035).
//
// Replaces:
// - lib/scheduler-occurrence.mjs's daily-only `computeScheduledOccurrenceAt`
//   (kept here, unchanged contract, now timezone-aware when a timezone is
//   given — `undefined`/`null` means the server clock, see below, same
//   as before).
// - The 4 copies of `msUntilNextBoundary`/`withinWindow`/`parseHHMM`
//   duplicated verbatim across src/gmail-intake-scheduler.ts,
//   src/scan-scheduler.ts, src/rank-scheduler.ts and
//   src/discovery-scheduler.ts.
//
// `scheduler_jobs` (migration v19, lib/scope-db.mjs) has no `next_run`
// column by design (ADR-0035): a stored "next run" instant can silently
// drift from the config that produced it (a `mode`/`daily_time`/
// `poll_interval_minutes`/`active_window_*` edit that forgets to also
// rewrite a cached next_run). Every function here is a pure function of
// (now, config) — nothing in this module ever reads or writes a persisted
// "next run" value; callers that want the next run instant call
// `computeNextRun()` fresh every time.
//
// Timezone: `timezone` is an IANA zone name (e.g. "America/Sao_Paulo") from
// `scheduler_jobs.timezone`. `undefined`/`null`/`""` means the SYSTEM timezone
// (the configured project timezone, src/system-time.ts; Taiga SCOPE Story #362 —
// before that it meant the host process's local zone, which was ET only
// because the host happens to be). A job may still be configured with its
// own IANA zone. In every case, all wall-clock arithmetic (window checks,
// boundary alignment, "HH:MM today/tomorrow") happens in that zone's wall
// clock via `Intl.DateTimeFormat`, then the result is converted to the UTC
// instant that zone's wall clock corresponds to — including DST
// transitions, since `Intl` resolves the zone's actual offset for the given
// instant rather than a fixed offset.

export type SchedulerMode = "interval" | "daily";

export interface IntervalConfig {
  mode: "interval";
  pollIntervalMinutes: number;
  activeWindowStart: string; // "HH:MM"
  activeWindowEnd: string; // "HH:MM"
  timezone?: string | null;
}

export interface DailyConfig {
  mode: "daily";
  dailyTime: string; // "HH:MM"
  timezone?: string | null;
  /**
   * Earliest instant at which a daily occurrence is valid, derived by the caller from canonical state (the later of the runtime-control
   * desired-state change and the last schedule edit) — never persisted by this module. A daily instant before it accrues no catch-up debt
   * (Task #804, ADR-0035: disabled periods and schedule edits manufacture no missed occurrences). Absent = no lower bound (pure-function callers).
   */
  validSince?: string | null;
}

export type SchedulerTimeConfig = IntervalConfig | DailyConfig;

/** Parses "HH:MM" into minutes-of-day. */
export function parseHHMM(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + (m || 0);
}

interface WallClockParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Reads `date`'s wall-clock components in `zone` (the server/container local clock when `zone` is falsy). */
function wallClockParts(date: Date, zone?: string | null): WallClockParts {
  if (!zone) {
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds() };
  }
  const timeZone = zone;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour === "24" ? "0" : parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** Minutes-of-day for `date`'s wall clock in `timeZone` (or the server local clock). */
function minutesOfDay(date: Date, timeZone?: string | null): number {
  const p = wallClockParts(date, timeZone);
  return p.hour * 60 + p.minute;
}

/**
 * Converts wall-clock components in `timeZone` (the server local clock when falsy) to the
 * UTC instant they represent. For a timezone, resolves the actual offset —
 * including DST — via `Intl` and iterates (converges in at most 2 passes:
 * one for the initial offset guess, one to correct for a DST boundary
 * crossed by that guess).
 */
function zonedTimeToUtc(parts: Omit<WallClockParts, "second"> & { second?: number }, zone?: string | null): Date {
  const second = parts.second ?? 0;
  if (!zone) return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);
  const timeZone = zone;
  // Initial guess: treat the wall-clock components as if they were UTC.
  let guess = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);
  for (let i = 0; i < 2; i++) {
    const resolved = wallClockParts(new Date(guess), timeZone);
    const resolvedMs = Date.UTC(resolved.year, resolved.month - 1, resolved.day, resolved.hour, resolved.minute, resolved.second);
    const wantedMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);
    const diff = wantedMs - resolvedMs;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

/** Whether `now` falls within an interval job's configured active window. */
export function withinWindow(now: Date, cfg: IntervalConfig): boolean {
  const m = minutesOfDay(now, cfg.timezone);
  return m >= parseHHMM(cfg.activeWindowStart) && m < parseHHMM(cfg.activeWindowEnd);
}

/**
 * Milliseconds until the next wall-clock boundary aligned to
 * `pollIntervalMinutes` since midnight in `timeZone` (the server local clock
 * when not given) — same idiom every *-scheduler.ts used inline before this
 * module existed: not real-time-precise, just predictable and resilient
 * across process restarts.
 */
export function msUntilNextBoundary(now: Date, pollIntervalMinutes: number, timeZone?: string | null): number {
  const intervalMs = Math.max(1, pollIntervalMinutes) * 60 * 1000;
  const wc = wallClockParts(now, timeZone);
  const midnight = zonedTimeToUtc({ year: wc.year, month: wc.month, day: wc.day, hour: 0, minute: 0, second: 0 }, timeZone).getTime();
  const elapsed = now.getTime() - midnight;
  const next = midnight + (Math.floor(elapsed / intervalMs) + 1) * intervalMs;
  return next - now.getTime();
}

/**
 * Next instant an interval job will actually fire: the next boundary
 * aligned to `pollIntervalMinutes` since midnight that also falls within
 * the configured active window. If the immediate next boundary lands
 * outside the window, advances boundary-by-boundary (bounded to 3 days of
 * boundaries — always sufficient since a window is checked every day) until
 * one lands inside it.
 */
export function computeNextIntervalRun(now: Date, cfg: IntervalConfig): Date {
  const intervalMs = Math.max(1, cfg.pollIntervalMinutes) * 60 * 1000;
  const maxBoundaries = Math.max(1, Math.ceil((3 * 24 * 60 * 60 * 1000) / intervalMs));
  let candidate = new Date(now.getTime() + msUntilNextBoundary(now, cfg.pollIntervalMinutes, cfg.timezone));
  for (let i = 0; i < maxBoundaries; i++) {
    if (withinWindow(candidate, cfg)) return candidate;
    candidate = new Date(candidate.getTime() + intervalMs);
  }
  return candidate;
}

/**
 * Next instant a daily job will actually fire: `dailyTime` on the current
 * calendar day (in `timezone`, or the server local clock) if that instant is still in the
 * future, otherwise `dailyTime` on the following calendar day.
 */
export function computeNextDailyRun(now: Date, cfg: DailyConfig): Date {
  const wc = wallClockParts(now, cfg.timezone);
  const minutes = parseHHMM(cfg.dailyTime);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  let candidate = zonedTimeToUtc({ year: wc.year, month: wc.month, day: wc.day, hour, minute }, cfg.timezone);
  if (candidate.getTime() <= now.getTime()) {
    const tomorrow = new Date(candidate.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowWc = wallClockParts(tomorrow, cfg.timezone);
    candidate = zonedTimeToUtc({ year: tomorrowWc.year, month: tomorrowWc.month, day: tomorrowWc.day, hour, minute }, cfg.timezone);
  }
  return candidate;
}

/**
 * The interval-mode "due instant" the tick currently executing corresponds
 * to — the most recent `pollIntervalMinutes` boundary at or before `now`
 * (floor, mirroring `msUntilNextBoundary`'s ceil). Deterministic across a
 * process restart within the same boundary window, unlike using raw `now`:
 * a scheduler that re-ties into the same tick after a crash recomputes the
 * identical `scheduled_for`, so `scheduler_occurrences`'s
 * `UNIQUE(job_key, scheduled_for)` recognizes it as the same occurrence
 * instead of minting a duplicate row a few milliseconds apart (Taiga SCOPE
 * Story #7 / Task #31).
 */
export function computeCurrentIntervalOccurrenceAt(now: Date, cfg: IntervalConfig): Date {
  const intervalMs = Math.max(1, cfg.pollIntervalMinutes) * 60 * 1000;
  const wc = wallClockParts(now, cfg.timezone);
  const midnight = zonedTimeToUtc({ year: wc.year, month: wc.month, day: wc.day, hour: 0, minute: 0, second: 0 }, cfg.timezone).getTime();
  const elapsed = now.getTime() - midnight;
  const boundary = midnight + Math.floor(elapsed / intervalMs) * intervalMs;
  return new Date(boundary);
}

/**
 * The single dispatcher every caller should use to get a job's next
 * execution instant — dispatches on `cfg.mode`. Never persisted (ADR-0035):
 * call this fresh whenever the value is needed (a Health/Dashboard read, a
 * scheduler's own tick loop), never cache it in `scheduler_jobs` or
 * anywhere else.
 */
export function computeNextRun(now: Date, cfg: SchedulerTimeConfig): Date {
  return cfg.mode === "daily" ? computeNextDailyRun(now, cfg) : computeNextIntervalRun(now, cfg);
}

/**
 * Canonical `scheduledOccurrenceAt` instant for a daily job's occurrence on
 * the calendar day of `referenceDate` (Taiga #449/#450/#518) — preserved
 * from lib/scheduler-occurrence.mjs verbatim in contract, now accepting an
 * optional `timeZone` (defaults to the server local clock). See that module's retired header for the full occurrence
 * writer contract this feeds into (#450).
 */
export function computeScheduledOccurrenceAt(referenceDate: Date, dailyTimeHHMM: string, timeZone?: string | null): string {
  const wc = wallClockParts(referenceDate, timeZone);
  const minutesOfDayValue = parseHHMM(dailyTimeHHMM);
  const hour = Math.floor(minutesOfDayValue / 60);
  const minute = minutesOfDayValue % 60;
  return zonedTimeToUtc({ year: wc.year, month: wc.month, day: wc.day, hour, minute }, timeZone).toISOString();
}

/**
 * The most recent daily instant at or before `now`: today's `dailyTime` if it has already passed, otherwise yesterday's. Never a future instant.
 */
export function computeLatestDailyOccurrenceAt(now: Date, cfg: DailyConfig): Date {
  const today = new Date(computeScheduledOccurrenceAt(now, cfg.dailyTime, cfg.timezone));
  if (today.getTime() <= now.getTime()) return today;
  const yesterdayWc = wallClockParts(new Date(today.getTime() - 24 * 60 * 60 * 1000), cfg.timezone);
  const minutes = parseHHMM(cfg.dailyTime);
  return zonedTimeToUtc({ year: yesterdayWc.year, month: yesterdayWc.month, day: yesterdayWc.day, hour: Math.floor(minutes / 60), minute: minutes % 60 }, cfg.timezone);
}

/**
 * Due-occurrence instant for the tick currently executing, dispatching on
 * `cfg.mode`. Interval jobs use the boundary floor
 * (`computeCurrentIntervalOccurrenceAt`). Daily jobs use the most recent
 * daily instant that has actually passed (`computeLatestDailyOccurrenceAt`),
 * never a future one: a scheduler that starts before today's `dailyTime`
 * does not run today's occurrence early, and one that starts after downtime of
 * any length names the single latest missed instant, so the catch-up is
 * COALESCED to one occurrence (Task #804). The unique `(job_key, scheduled_for)`
 * identity makes a repeated tick or restart a no-op.
 */
export function computeCurrentOccurrenceAt(now: Date, cfg: SchedulerTimeConfig): Date {
  if (cfg.mode === "daily") return computeLatestDailyOccurrenceAt(now, cfg);
  return computeCurrentIntervalOccurrenceAt(now, cfg);
}

/**
 * Whether the job should actually execute on this tick, dispatching on
 * `cfg.mode`. Interval jobs still gate on the configured active window
 * (`withinWindow`). A daily job is due when its latest passed daily instant
 * is a VALID occurrence: not before `validSince` (a disabled period or a
 * schedule edit accrues no debt). Coalesced catch-up policy (Task #804,
 * ADR-0035): after any downtime at most that one overdue occurrence runs, as
 * soon as possible; normal scheduling then resumes at the next derived instant.
 */
export function isRunDue(now: Date, cfg: SchedulerTimeConfig): boolean {
  if (cfg.mode !== "daily") return withinWindow(now, cfg);
  if (cfg.validSince == null) return true;
  const since = Date.parse(cfg.validSince);
  if (Number.isNaN(since)) return false; // validity cannot be proven: fail toward no fabricated debt
  return computeLatestDailyOccurrenceAt(now, cfg).getTime() >= since;
}

/**
 * Milliseconds until the next tick, dispatching on `cfg.mode`. Interval
 * jobs keep the existing wall-clock-boundary polling
 * (`msUntilNextBoundary`). Daily jobs wake exactly once at the next
 * `dailyTime` instant (`computeNextDailyRun`) rather than polling.
 */
export function msUntilNextRun(now: Date, cfg: SchedulerTimeConfig): number {
  if (cfg.mode === "daily") {
    return Math.max(0, computeNextDailyRun(now, cfg).getTime() - now.getTime());
  }
  return msUntilNextBoundary(now, cfg.pollIntervalMinutes, cfg.timezone);
}
