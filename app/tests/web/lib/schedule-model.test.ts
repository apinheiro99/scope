// Run: node --test tests/lib/schedule-model.test.mjs
//
// Regression baseline for Story #349 (Milestone 52 — "Make operational
// schedules configurable and reflected in Dashboard") and its Task #31
// cut-over (ADR-0035, Taiga SCOPE Story #7): mode is read from the real
// `scheduler_jobs.mode` column, never inferred from a cadence threshold.
// Getting that dispatch or the wall-clock alignment wrong silently mislabels
// Config's schedule editor and Dashboard's next-run text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inferMode, humanIntent, previewRuns, nextRunLabel } from "../../../src/lib/operational/schedule-model.ts";
// The project timezone is configuration; these tests pin one configured zone as their fixture (config-driven-timezone.test.ts covers others).
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

test("inferMode: no configured object or no cadence is observed_only", () => {
  assert.equal(inferMode(undefined), "observed_only");
  assert.equal(inferMode({ enabled: true }), "observed_only");
});

test("inferMode: mode 'interval' (or absent) with a cadence is interval", () => {
  assert.equal(inferMode({ pollIntervalMinutes: 5, mode: "interval" }), "interval");
  assert.equal(inferMode({ pollIntervalMinutes: 360 }), "interval");
});

test("inferMode: mode 'daily' with a cadence is daily, regardless of the cadence value", () => {
  assert.equal(inferMode({ pollIntervalMinutes: 10, mode: "daily" }), "daily");
  assert.equal(inferMode({ pollIntervalMinutes: 1440, mode: "daily" }), "daily");
});

test("humanIntent: observed_only surfaces an explicit 'no schedule' message, never a guess", () => {
  const { headline, subtext } = humanIntent(undefined);
  assert.equal(headline, "Observed only");
  assert.match(subtext, /No schedule configured/);
});

test("humanIntent: daily mode reports the configured daily time", () => {
  const { headline, subtext } = humanIntent({
    mode: "daily",
    pollIntervalMinutes: 1440,
    dailyTime: "09:00",
  });
  assert.equal(headline, "Daily at 09:00");
  assert.match(subtext, /09:00/);
});

test("humanIntent: interval mode reports cadence and window", () => {
  const { headline } = humanIntent({
    pollIntervalMinutes: 15,
    activeWindowStart: "08:00",
    activeWindowEnd: "20:00",
  });
  assert.equal(headline, "Every 15 min between 08:00 and 20:00");
});

test("previewRuns: daily mode returns N future occurrences at the given HH:MM, rolling to tomorrow if already past", () => {
  const runs = previewRuns("daily", "00:00", undefined, undefined, 3);
  assert.equal(runs.length, 3);
  for (let i = 1; i < runs.length; i++) {
    assert.equal(runs[i].getTime() - runs[i - 1].getTime(), 24 * 60 * 60_000, "daily occurrences must be exactly 24h apart");
  }
  assert.ok(runs.every((d) => d.getTime() > Date.now()), "every preview run must be in the future");
});

test("previewRuns: daily mode with an invalid HH:MM returns no runs instead of guessing", () => {
  assert.deepEqual(previewRuns("daily", "25:99", undefined, undefined, 3), []);
  assert.deepEqual(previewRuns("daily", undefined, undefined, undefined, 3), []);
});

test("previewRuns: interval mode returns N occurrences spaced exactly by cadenceMinutes", () => {
  const runs = previewRuns("interval", undefined, "00:00", 30, 4);
  assert.equal(runs.length, 4);
  for (let i = 1; i < runs.length; i++) {
    assert.equal(runs[i].getTime() - runs[i - 1].getTime(), 30 * 60_000);
  }
});

test("previewRuns: interval mode with zero/negative/missing cadence returns no runs", () => {
  assert.deepEqual(previewRuns("interval", undefined, "00:00", 0, 3), []);
  assert.deepEqual(previewRuns("interval", undefined, "00:00", -5, 3), []);
  assert.deepEqual(previewRuns("interval", undefined, undefined, 30, 3), []);
});

test("previewRuns: observed_only mode always returns an empty preview", () => {
  assert.deepEqual(previewRuns("observed_only", "09:00", "08:00", 15, 5), []);
});

test("nextRunLabel: disabled schedule reports 'Disabled' even if a cadence is configured", () => {
  const label = nextRunLabel({ enabled: false, pollIntervalMinutes: 1440, activeWindowStart: "09:00" }, undefined);
  assert.equal(label, "Disabled");
});

test("nextRunLabel: observed_only (no configured schedule) reports 'Unavailable'", () => {
  assert.equal(nextRunLabel(undefined, undefined), "Unavailable");
});

test("nextRunLabel: interval mode falls back to lastRunAt + cadence when wall-clock alignment can't be computed", () => {
  const lastRunAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const label = nextRunLabel({ enabled: true, pollIntervalMinutes: 15 }, lastRunAt);
  assert.notEqual(label, "Unavailable");
});
