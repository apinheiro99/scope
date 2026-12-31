// Run: node --test tests/lib/format-time.test.mjs
//
// Regression baseline for Story #375 (Task #379 — shared timestamp/timezone
// formatter). Product rule: never show raw ISO/UTC/Z as primary text; always
// include seconds and a short timezone label.
import { test } from "node:test";
import assert from "node:assert/strict";
import { humanizeTimestamp, rawTimestamp } from "../../../src/lib/operational/format-time.ts";
// The project timezone is configuration; these tests pin one configured zone as their fixture (config-driven-timezone.test.ts covers others).
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

test("humanizeTimestamp never renders raw ISO for a valid timestamp", () => {
  const out = humanizeTimestamp(new Date().toISOString());
  assert.doesNotMatch(out, /\d{4}-\d{2}-\d{2}T/, "must not fall back to raw ISO");
  assert.doesNotMatch(out, /Z$/, "must not leak a bare Z suffix");
});

test("humanizeTimestamp always includes seconds and a timezone label", () => {
  const out = humanizeTimestamp(new Date().toISOString());
  assert.match(out, /:\d{2}:\d{2}\s?(AM|PM)?\s*\S+$/, "expected HH:MM:SS plus a timezone label");
});

// Today/Tomorrow/Yesterday are decided against the SERVER-stamped asOf (its offset is the server wall clock), never the browser clock.
test("humanizeTimestamp labels today/tomorrow/yesterday relative to the server-stamped asOf", () => {
  const asOf = "2026-10-31T06:30:00.000-04:00";
  assert.equal(humanizeTimestamp("2026-10-31T01:00:00.000-04:00", asOf), "Today, 1:00:00 AM UTC-04:00");
  assert.match(humanizeTimestamp("2026-11-01T09:15:00.000-04:00", asOf), /^Tomorrow, 9:15:00 AM UTC-04:00$/);
  assert.match(humanizeTimestamp("2026-10-30T23:59:59.000-04:00", asOf), /^Yesterday, 11:59:59 PM UTC-04:00$/);
  assert.match(humanizeTimestamp("2026-10-20T12:00:00.000-04:00", asOf), /^Oct 20, 2026, 12:00:00 PM UTC-04:00$/);
});

test("the browser timezone never changes what is shown (Task #879)", () => {
  const iso = "2026-01-15T17:00:04Z";
  process.env.TZ = "Asia/Tokyo";
  const a = humanizeTimestamp(iso);
  process.env.TZ = "Pacific/Auckland";
  const b = humanizeTimestamp(iso);
  process.env.TZ = "America/New_York";
  assert.equal(a, "Jan 15, 2026, 5:00:04 PM UTC");
  assert.equal(b, a);
  assert.equal(humanizeTimestamp("2026-01-15T12:00:04.000-05:00"), "Jan 15, 2026, 12:00:04 PM UTC-05:00");
});

test("humanizeTimestamp falls back to full date for values outside the +/-1 day window", () => {
  const farFuture = new Date(Date.now() + 10 * 24 * 60 * 60_000);
  const out = humanizeTimestamp(farFuture.toISOString());
  assert.doesNotMatch(out, /^(Today|Tomorrow|Yesterday),/);
});

test("humanizeTimestamp returns 'Unknown' for null/undefined/sentinel/unparseable input, never a guess", () => {
  assert.equal(humanizeTimestamp(null), "Unknown");
  assert.equal(humanizeTimestamp(undefined), "Unknown");
  assert.equal(humanizeTimestamp("unknown"), "Unknown");
  assert.equal(humanizeTimestamp("—"), "Unknown");
  assert.equal(humanizeTimestamp("not-a-timestamp"), "Unknown");
});

test("rawTimestamp is the escape hatch that returns the raw ISO string unchanged", () => {
  const iso = "2026-08-28T17:00:04.000Z";
  assert.equal(rawTimestamp(iso), iso);
  assert.equal(rawTimestamp(null), "unknown");
  assert.equal(rawTimestamp(undefined), "unknown");
});
