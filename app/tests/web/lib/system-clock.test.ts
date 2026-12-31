// Run: node --test tests/lib/system-clock.test.ts   (also run it under TZ=UTC and TZ=Asia/Tokyo: the answers must not change)
// Taiga SCOPE Story #362 / Task #365: web time logic follows the SERVER zone (here pinned to America/New_York), never the browser zone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, offsetLabel, offsetMinutesOf, systemDateLabel, systemDay, systemMinutesOfDay, systemWallClockToInstant } from "../../../src/lib/operational/system-clock.ts";
import { previewRuns } from "../../../src/lib/operational/schedule-model.ts";
import { isWithinActiveWindow } from "../../../src/lib/operational/dashboard-status.ts";
import { systemISODate } from "../../../web/src/lib/followups.ts";
// The server/container clock is the only authority (Task #879); these tests pin the process zone as their fixture.
process.env.TZ = "America/New_York";

const at = (iso: string) => Date.parse(iso);

test("system day and minutes of day are the ET wall clock", () => {
  assert.equal(systemDay(at("2026-10-12T02:54:00Z")), "2026-10-11");
  assert.equal(systemMinutesOfDay(at("2026-10-12T02:54:00Z")), 22 * 60 + 54);
  assert.equal(systemMinutesOfDay(at("2026-01-15T05:00:00Z")), 0); // EST midnight
  assert.equal(systemDateLabel(at("2026-10-12T02:54:00Z")), "Sunday, Oct 11");
  assert.equal(systemISODate(new Date("2026-10-12T02:54:00Z")), "2026-10-11");
});

test("addDays is calendar arithmetic", () => {
  assert.equal(addDays("2026-10-31", 1), "2026-11-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
});

test("ET wall clock to instant respects DST on both sides of the changes", () => {
  assert.equal(systemWallClockToInstant("2026-10-11", 9, 0), at("2026-10-11T13:00:00Z")); // EDT
  assert.equal(systemWallClockToInstant("2026-11-02", 9, 0), at("2026-11-02T14:00:00Z")); // EST after fall-back
  assert.equal(systemWallClockToInstant("2026-03-09", 9, 0), at("2026-03-09T13:00:00Z")); // EDT after spring-forward
  assert.equal(systemWallClockToInstant("2026-11-01", 0, 0), at("2026-11-01T04:00:00Z")); // midnight of the 25-hour day
});

test("daily preview: 09:00 ET on successive ET days, across the fall-back change (11-01 09:00 is already EST)", () => {
  const runs = previewRuns("daily", "09:00", undefined, undefined, 3, at("2026-10-31T15:00:00Z")).map((d) => d.toISOString());
  assert.deepEqual(runs, ["2026-11-01T14:00:00.000Z", "2026-11-02T14:00:00.000Z", "2026-11-03T14:00:00.000Z"]);
});

test("daily preview rolls to tomorrow ET when today's time has passed (22:54 ET, daily 09:00)", () => {
  const runs = previewRuns("daily", "09:00", undefined, undefined, 1, at("2026-10-12T02:54:00Z"));
  assert.equal(runs[0].toISOString(), "2026-10-12T13:00:00.000Z");
});

test("interval preview aligns to ET midnight", () => {
  const runs = previewRuns("interval", undefined, "00:00", 60, 2, at("2026-10-12T02:54:00Z")).map((d) => d.toISOString());
  assert.deepEqual(runs, ["2026-10-12T03:00:00.000Z", "2026-10-12T04:00:00.000Z"]); // 23:00 and 00:00 ET
});

test("active window is read on the ET wall clock", () => {
  const cfg = { activeWindowStart: "09:00", activeWindowEnd: "17:00" } as never;
  assert.equal(isWithinActiveWindow(cfg, new Date("2026-10-11T14:00:00Z")), true); // 10:00 ET
  assert.equal(isWithinActiveWindow(cfg, new Date("2026-10-12T02:54:00Z")), false); // 22:54 ET
  const wrap = { activeWindowStart: "22:00", activeWindowEnd: "06:00" } as never;
  assert.equal(isWithinActiveWindow(wrap, new Date("2026-10-12T02:54:00Z")), true); // 22:54 ET inside the wrap window
});

test("offsets come from server-stamped values; with none, the server process clock is used and a browser gets UTC, never its own zone", () => {
  assert.equal(offsetMinutesOf("2026-10-31T06:30:00.000-04:00"), -240);
  assert.equal(offsetMinutesOf("2026-10-31T10:30:00Z"), 0);
  assert.equal(offsetMinutesOf("2026-10-31T10:30:00+05:30"), 330);
  assert.equal(offsetMinutesOf("2026-10-31"), null);
  assert.equal(offsetLabel(-240), "UTC-04:00");
  assert.equal(offsetLabel(0), "UTC");
  // Server process (no window): its own clock, DST by the OS.
  assert.equal(systemDay(at("2026-10-12T02:54:00Z")), "2026-10-11");
  // An explicit server offset decides the day whatever the process zone is.
  assert.equal(systemDay(at("2026-10-12T02:54:00Z"), -240), "2026-10-11");
  assert.equal(systemDay(at("2026-10-12T02:54:00Z"), 540), "2026-10-12");
  assert.equal(systemMinutesOfDay(at("2026-10-12T02:54:00Z"), 540), 11 * 60 + 54);
  assert.equal(systemWallClockToInstant("2026-10-12", 9, 0, -240), at("2026-10-12T13:00:00Z"));
  const g = globalThis as Record<string, unknown>;
  g.window = {};
  try {
    process.env.TZ = "Asia/Tokyo"; // the "browser" zone must not leak in
    assert.equal(systemDay(at("2026-10-12T02:54:00Z")), "2026-10-12"); // UTC, not Tokyo's 11:54 same day nor New York
    assert.equal(systemMinutesOfDay(at("2026-10-12T02:54:00Z")), 2 * 60 + 54);
  } finally {
    delete g.window;
    process.env.TZ = "America/New_York";
  }
});

test("the active window is read on the server wall clock carried by the server-stamped asOf", () => {
  const cfg = { activeWindowStart: "09:00", activeWindowEnd: "17:00" } as never;
  assert.equal(isWithinActiveWindow(cfg, new Date("2026-10-11T14:00:00Z"), "2026-10-11T10:00:00.000-04:00"), true);
  assert.equal(isWithinActiveWindow(cfg, new Date("2026-10-11T14:00:00Z"), "2026-10-11T23:00:00.000+09:00"), false); // 23:00 in a +09:00 server
});
