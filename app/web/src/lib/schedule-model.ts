// GENERATED MIRROR of src/lib/operational/schedule-model.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// Pure schedule-model helpers shared by Config's editor and (indirectly, via
// the same /schedulers source) Dashboard. No fetching, no state — takes the
// observability API's `configured` shape and derives human-readable intent.
//
// Mode comes straight from `configured.mode` — the real `scheduler_jobs.mode`
// column (migration v19; ADR-0035, Taiga SCOPE Story #7 / Task #31). No
// cadence-threshold inference and no daily-as-a-1440-minute-interval
// simulation: that heuristic is retired along with the fake write path it
// used to mirror.
import type { SchedulerEntry } from "./dashboard-status.ts";
import { humanizeTimestamp } from "./format-time.ts";
import { addDays, systemDay, systemWallClockToInstant } from "./system-clock.ts";

export type ScheduleMode = "daily" | "interval" | "observed_only";

export type Configured = SchedulerEntry["configured"];

export function inferMode(configured: Configured | undefined): ScheduleMode {
  if (!configured || !configured.pollIntervalMinutes) return "observed_only";
  return configured.mode === "daily" ? "daily" : "interval";
}

export function humanIntent(configured: Configured | undefined): { headline: string; subtext: string } {
  const mode = inferMode(configured);
  if (mode === "observed_only" || !configured) {
    return { headline: "Observed only", subtext: "No schedule configured for this signal" };
  }
  const { activeWindowStart: start, activeWindowEnd: end, pollIntervalMinutes: cadence, dailyTime } = configured;
  if (mode === "daily") {
    return {
      headline: dailyTime ? `Daily at ${dailyTime}` : "Daily",
      subtext: dailyTime ? `Runs once a day at ${dailyTime}` : "Daily time unavailable",
    };
  }
  return {
    headline: start && end && cadence ? `Every ${cadence} min between ${start} and ${end}` : "Interval schedule",
    subtext: start && end && cadence ? `Implemented as ${start}–${end} window, ${cadence} min cadence` : "Window/cadence unavailable",
  };
}

function parseHHMM(hhmm: string): { h: number; m: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return { h, m };
}

/**
 * Next N occurrences for the preview list in the edit modal. Client-side
 * estimate only, computed the same way the daily/interval semantics are
 * implemented server-side — never fabricated, and callers should still show
 * this as a preview, not a guarantee (a scheduler tick can be delayed by an
 * in-flight run).
 */
export function previewRuns(mode: ScheduleMode, dailyTime: string | undefined, windowStart: string | undefined, cadenceMinutes: number | undefined, count = 5, nowMs: number = Date.now()): Date[] {
  const now = new Date(nowMs);
  const out: Date[] = [];
  if (mode === "daily") {
    const t = parseHHMM(dailyTime || "");
    if (!t) return [];
    // The daily time is a wall-clock time in the configured system zone, on successive days of that zone.
    let day = systemDay(now);
    if (systemWallClockToInstant(day, t.h, t.m) <= nowMs) day = addDays(day, 1);
    for (let i = 0; i < count; i++) {
      out.push(new Date(systemWallClockToInstant(day, t.h, t.m)));
      day = addDays(day, 1);
    }
    return out;
  }
  if (mode === "interval") {
    const t = parseHHMM(windowStart || "");
    if (!t || !cadenceMinutes || cadenceMinutes <= 0) return [];
    // Align to wall-clock boundaries since midnight in the system zone, same idiom as
    // scan-scheduler.ts's msUntilNextBoundary — approximate, for preview only.
    const midnight = new Date(systemWallClockToInstant(systemDay(now), 0, 0));
    const intervalMs = cadenceMinutes * 60_000;
    let next = new Date(Math.ceil((now.getTime() - midnight.getTime()) / intervalMs) * intervalMs + midnight.getTime());
    if (next <= now) next = new Date(next.getTime() + intervalMs);
    for (let i = 0; i < count; i++) {
      out.push(new Date(next));
      next = new Date(next.getTime() + intervalMs);
    }
    return out;
  }
  return [];
}

export function nextRunLabel(configured: Configured | undefined, lastRunAt: string | undefined): string {
  const mode = inferMode(configured);
  if (mode === "observed_only" || !configured) return "Unavailable";
  if (!configured.enabled) return "Disabled";
  if (mode === "daily") {
    const runs = previewRuns("daily", configured.dailyTime ?? undefined, undefined, undefined, 1);
    return runs[0] ? humanizeTimestamp(runs[0].toISOString()) : "Unavailable";
  }
  // interval: prefer wall-clock alignment; fall back to lastSeen+cadence
  const runs = previewRuns("interval", undefined, configured.activeWindowStart, configured.pollIntervalMinutes, 1);
  if (runs[0]) return humanizeTimestamp(runs[0].toISOString());
  if (lastRunAt && lastRunAt !== "unknown" && configured.pollIntervalMinutes) {
    const t = Date.parse(lastRunAt);
    if (!Number.isNaN(t)) return humanizeTimestamp(new Date(t + configured.pollIntervalMinutes * 60_000).toISOString());
  }
  return "Unavailable";
}
