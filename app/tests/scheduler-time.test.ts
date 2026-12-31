// tests/scheduler-time.test.ts — regression tests for lib/scheduler-time.ts
// (Taiga SCOPE Story #7 / Task #30, ADR-0035): canonical interval + daily
// next-run derivation. `next_run` is never persisted (no such column on
// scheduler_jobs) — every test here calls the pure `compute*` functions
// fresh against an explicit `now`, the same way any real caller must.

import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pass, fail } from './helpers.mjs';
import {
  parseHHMM,
  withinWindow,
  msUntilNextBoundary,
  computeNextIntervalRun,
  computeNextDailyRun,
  computeNextRun,
  computeScheduledOccurrenceAt,
} from '../lib/scheduler-time.ts';

import { systemWallClockToInstant } from '../src/system-time.ts';

// The server/container clock is the only authority (Task #879); this suite pins New York as the process zone.
const priorTz = process.env.TZ;
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)
try {
/** A wall-clock time in the configured system zone (pinned to New York above); month is 0-based like Date, always year 2026. */
const etDate = (month: number, day: number, hour: number, minute: number, second = 0): Date =>
  new Date(systemWallClockToInstant(`2026-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`, hour, minute, second));


// ---------------------------------------------------------------------------
// parseHHMM
// ---------------------------------------------------------------------------
{
  if (parseHHMM('08:00') === 480) pass('parseHHMM: 08:00 -> 480 minutes');
  else fail(`parseHHMM: expected 480, got ${parseHHMM('08:00')}`);

  if (parseHHMM('23:59') === 1439) pass('parseHHMM: 23:59 -> 1439 minutes');
  else fail(`parseHHMM: expected 1439, got ${parseHHMM('23:59')}`);
}

// ---------------------------------------------------------------------------
// interval mode: withinWindow
// ---------------------------------------------------------------------------
{
  const cfg = { mode: 'interval', pollIntervalMinutes: 10, activeWindowStart: '08:00', activeWindowEnd: '20:00' };
  const inside = etDate(7, 30, 12, 0, 0);
  const before = etDate(7, 30, 7, 59, 0);
  const atEnd = etDate(7, 30, 20, 0, 0);
  if (withinWindow(inside, cfg)) pass('withinWindow: 12:00 is inside 08:00-20:00');
  else fail('withinWindow: expected 12:00 to be inside the window');
  if (!withinWindow(before, cfg)) pass('withinWindow: 07:59 is outside 08:00-20:00');
  else fail('withinWindow: expected 07:59 to be outside the window');
  if (!withinWindow(atEnd, cfg)) pass('withinWindow: window end is exclusive');
  else fail('withinWindow: expected 20:00 (end) to be outside the window');
}

// ---------------------------------------------------------------------------
// interval mode: msUntilNextBoundary aligns to local midnight
// ---------------------------------------------------------------------------
{
  const now = etDate(7, 30, 12, 7, 0); // 12:07, 10-min cadence -> next boundary 12:10
  const ms = msUntilNextBoundary(now, 10);
  const expectedMs = 3 * 60 * 1000; // 3 minutes to 12:10
  if (ms === expectedMs) pass('msUntilNextBoundary: aligns to the next 10-minute wall-clock boundary');
  else fail(`msUntilNextBoundary: expected ${expectedMs}ms, got ${ms}ms`);
}

// ---------------------------------------------------------------------------
// interval mode: computeNextIntervalRun returns the next boundary when it
// already falls inside the window
// ---------------------------------------------------------------------------
{
  const cfg = { mode: 'interval', pollIntervalMinutes: 10, activeWindowStart: '08:00', activeWindowEnd: '20:00' };
  const now = etDate(7, 30, 12, 7, 0);
  const next = computeNextIntervalRun(now, cfg);
  const expected = etDate(7, 30, 12, 10, 0);
  if (next.getTime() === expected.getTime()) pass('computeNextIntervalRun: next boundary inside window is returned directly');
  else fail(`computeNextIntervalRun: expected ${expected.toISOString()}, got ${next.toISOString()}`);
}

// ---------------------------------------------------------------------------
// interval mode: computeNextIntervalRun skips boundaries outside the window,
// landing on the next day's window start
// ---------------------------------------------------------------------------
{
  const cfg = { mode: 'interval', pollIntervalMinutes: 360, activeWindowStart: '00:00', activeWindowEnd: '23:59' };
  // A job whose window is nearly all-day but not quite (mirrors the real
  // scan/rank job seed) — boundary landing at/after 23:59 must roll to the
  // next window start, not fire outside the configured window.
  const now = etDate(7, 30, 22, 0, 0);
  const next = computeNextIntervalRun(now, cfg);
  if (withinWindow(next, cfg)) pass('computeNextIntervalRun: never returns an instant outside the configured window');
  else fail(`computeNextIntervalRun: returned ${next.toISOString()}, which is outside the window`);
}

// ---------------------------------------------------------------------------
// daily mode: computeNextDailyRun picks today if still due, tomorrow if past
// ---------------------------------------------------------------------------
{
  const cfg = { mode: 'daily', dailyTime: '21:26' };
  const beforeDue = etDate(7, 30, 15, 0, 0);
  const afterDue = etDate(7, 30, 22, 0, 0);

  const todayRun = computeNextDailyRun(beforeDue, cfg);
  const expectedToday = etDate(7, 30, 21, 26, 0);
  if (todayRun.getTime() === expectedToday.getTime()) pass('computeNextDailyRun: still-due time today is returned as-is');
  else fail(`computeNextDailyRun: expected ${expectedToday.toISOString()}, got ${todayRun.toISOString()}`);

  const tomorrowRun = computeNextDailyRun(afterDue, cfg);
  const expectedTomorrow = etDate(7, 31, 21, 26, 0);
  if (tomorrowRun.getTime() === expectedTomorrow.getTime()) pass('computeNextDailyRun: rolls to tomorrow once the daily time has passed');
  else fail(`computeNextDailyRun: expected ${expectedTomorrow.toISOString()}, got ${tomorrowRun.toISOString()}`);
}

// ---------------------------------------------------------------------------
// computeNextRun dispatches on mode
// ---------------------------------------------------------------------------
{
  const now = etDate(7, 30, 12, 7, 0);
  const intervalCfg = { mode: 'interval', pollIntervalMinutes: 10, activeWindowStart: '08:00', activeWindowEnd: '20:00' };
  const dailyCfg = { mode: 'daily', dailyTime: '21:26' };
  const intervalNext = computeNextRun(now, intervalCfg);
  const dailyNext = computeNextRun(now, dailyCfg);
  if (intervalNext.getTime() === computeNextIntervalRun(now, intervalCfg).getTime()) pass('computeNextRun: dispatches interval mode to computeNextIntervalRun');
  else fail('computeNextRun: interval dispatch mismatch');
  if (dailyNext.getTime() === computeNextDailyRun(now, dailyCfg).getTime()) pass('computeNextRun: dispatches daily mode to computeNextDailyRun');
  else fail('computeNextRun: daily dispatch mismatch');
}

// ---------------------------------------------------------------------------
// timezone: a daily job in a different timezone fires at the local instant
// of that zone, not the process's local zone
// ---------------------------------------------------------------------------
{
  // America/Sao_Paulo is UTC-3 (no DST as of 2026). "10:00" there on
  // 2026-08-30 is 13:00 UTC.
  const cfg = { mode: 'daily', dailyTime: '10:00', timezone: 'America/Sao_Paulo' };
  const now = new Date(Date.UTC(2026, 7, 30, 5, 0, 0)); // 05:00 UTC = 02:00 in Sao Paulo, still before due
  const next = computeNextDailyRun(now, cfg);
  const expectedUtc = new Date(Date.UTC(2026, 7, 30, 13, 0, 0));
  if (next.getTime() === expectedUtc.getTime()) pass('computeNextDailyRun: America/Sao_Paulo 10:00 resolves to 13:00 UTC');
  else fail(`computeNextDailyRun: expected ${expectedUtc.toISOString()}, got ${next.toISOString()}`);
}

// ---------------------------------------------------------------------------
// timezone + DST: America/New_York crosses its fall-back transition
// (2026-11-01 02:00 EDT -> 01:00 EST). A daily job at 09:00 local must keep
// firing at the correct UTC instant on both sides of the transition.
// ---------------------------------------------------------------------------
{
  const cfg = { mode: 'daily', dailyTime: '09:00', timezone: 'America/New_York' };

  // Before the transition (2026-10-15): New York is EDT, UTC-4. 09:00 EDT = 13:00 UTC.
  const beforeDst = new Date(Date.UTC(2026, 9, 15, 6, 0, 0));
  const beforeNext = computeNextDailyRun(beforeDst, cfg);
  const expectedBefore = new Date(Date.UTC(2026, 9, 15, 13, 0, 0));
  if (beforeNext.getTime() === expectedBefore.getTime()) pass('computeNextDailyRun: America/New_York 09:00 is 13:00 UTC before the DST fall-back');
  else fail(`computeNextDailyRun: expected ${expectedBefore.toISOString()}, got ${beforeNext.toISOString()}`);

  // After the transition (2026-11-15): New York is EST, UTC-5. 09:00 EST = 14:00 UTC.
  const afterDst = new Date(Date.UTC(2026, 10, 15, 6, 0, 0));
  const afterNext = computeNextDailyRun(afterDst, cfg);
  const expectedAfter = new Date(Date.UTC(2026, 10, 15, 14, 0, 0));
  if (afterNext.getTime() === expectedAfter.getTime()) pass('computeNextDailyRun: America/New_York 09:00 is 14:00 UTC after the DST fall-back');
  else fail(`computeNextDailyRun: expected ${expectedAfter.toISOString()}, got ${afterNext.toISOString()}`);
}

// ---------------------------------------------------------------------------
// computeScheduledOccurrenceAt: preserved contract from
// lib/scheduler-occurrence.mjs (determinism across calls within the same
// calendar day, distinctness across calendar days / schedule changes)
// ---------------------------------------------------------------------------
{
  const referenceDate = etDate(7, 30, 3, 0, 0);
  const result = computeScheduledOccurrenceAt(referenceDate, '21:26');
  const expected = etDate(7, 30, 21, 26, 0).toISOString();
  if (result === expected) pass('computeScheduledOccurrenceAt: applies configured time to the reference calendar day');
  else fail(`computeScheduledOccurrenceAt: expected ${expected}, got ${result}`);

  const day = (h: number, m: number) => etDate(7, 30, h, m, 0);
  const before = computeScheduledOccurrenceAt(day(15, 0), '21:26');
  const after = computeScheduledOccurrenceAt(day(22, 30), '21:26');
  if (before === after) pass('computeScheduledOccurrenceAt: identical key before/after the due time on the same day');
  else fail(`computeScheduledOccurrenceAt: expected identical keys, got before=${before} after=${after}`);

  const today = computeScheduledOccurrenceAt(etDate(7, 30, 12, 0, 0), '08:00');
  const tomorrow = computeScheduledOccurrenceAt(etDate(7, 31, 12, 0, 0), '08:00');
  if (today !== tomorrow) pass('computeScheduledOccurrenceAt: distinct calendar days yield distinct keys');
  else fail(`computeScheduledOccurrenceAt: expected distinct keys, both were ${today}`);
}

// ---------------------------------------------------------------------------
// A job with NO timezone of its own follows the server/container clock: the same job config and instant give each process zone's wall clock.
// Each zone runs in a child process because the zone is the process's own (TZ), never a setting.
// ---------------------------------------------------------------------------
{
  const probe = (tz: string): string => execFileSync(process.execPath, ['--input-type=module', '-e',
    "const {computeNextDailyRun}=await import('./lib/scheduler-time.ts');" +
    "process.stdout.write(computeNextDailyRun(new Date(Date.UTC(2026,9,15,6,0,0)),{mode:'daily',dailyTime:'09:00'}).toISOString());",
  ], { cwd: join(dirname(fileURLToPath(import.meta.url)), '..'), env: { ...process.env, TZ: tz }, encoding: 'utf-8' }).trim();
  const ny = probe('America/New_York');
  const tk = probe('Asia/Tokyo');
  const lx = probe('Europe/Lisbon');
  if (ny === '2026-10-15T13:00:00.000Z' && tk === '2026-10-16T00:00:00.000Z' && lx === '2026-10-15T08:00:00.000Z') pass('a job without its own timezone runs 09:00 on the process clock (New York 13:00Z, Tokyo next day 00:00Z because 09:00 JST already passed, Lisbon 08:00Z, DST by the OS)');
  else fail(`process-clock wall clock: ny=${ny} tokyo=${tk} lisbon=${lx}`);
}
} finally {
  if (priorTz === undefined) delete process.env.TZ; else process.env.TZ = priorTz;
}
