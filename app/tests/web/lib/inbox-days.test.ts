// Run: node --test tests/lib/inbox-days.test.ts
// Taiga SCOPE Issue #361: Pipeline "today / yesterday" must follow America/New_York, not UTC midnight.
import { test } from "node:test";
import assert from "node:assert/strict";
import { daysSince, systemDay } from "../../../web/src/lib/inbox.ts";
// The project timezone is configuration; these tests pin one configured zone as their fixture (config-driven-timezone.test.ts covers others).
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

const at = (iso: string) => Date.parse(iso);

test("a posting dated 2026-10-11 is today for the whole ET day, including 22:54 ET (= 02:54Z on 10-12)", () => {
  assert.equal(daysSince("2026-10-11", at("2026-10-12T02:54:00Z")), 0); // the PO's observation: 22:54 EDT
  assert.equal(daysSince("2026-10-11", at("2026-10-11T04:00:00Z")), 0); // 00:00 EDT, first instant of the day
  assert.equal(daysSince("2026-10-11", at("2026-10-12T03:59:59Z")), 0); // 23:59:59 EDT
});

test("it becomes yesterday at midnight ET, not at midnight UTC", () => {
  assert.equal(daysSince("2026-10-11", at("2026-10-12T04:00:00Z")), 1); // 00:00:00 EDT on 10-12
  assert.equal(daysSince("2026-10-11", at("2026-10-12T04:05:00Z")), 1); // just after midnight ET
  assert.equal(daysSince("2026-10-11", at("2026-10-12T00:00:00Z")), 0); // midnight UTC, still 8 PM ET on 10-11
});

test("DST is handled by the IANA zone: fall-back (2026-11-01) and spring-forward (2026-03-08) days keep calendar semantics", () => {
  assert.equal(systemDay(at("2026-11-02T04:59:59Z")), "2026-11-01"); // 23:59:59 EST after the 25-hour day
  assert.equal(systemDay(at("2026-11-02T05:00:00Z")), "2026-11-02");
  assert.equal(daysSince("2026-11-01", at("2026-11-02T05:00:00Z")), 1);
  assert.equal(daysSince("2026-03-08", at("2026-03-09T03:59:59Z")), 0); // 23:59:59 EDT on 03-08 (the 23-hour day), still today
  assert.equal(daysSince("2026-03-08", at("2026-03-09T04:00:00Z")), 1); // 00:00:00 EDT on 03-09
});

test("older dates count whole calendar days; invalid or non date-only input is null", () => {
  assert.equal(daysSince("2026-10-04", at("2026-10-12T02:54:00Z")), 7); // 7 days before 10-11 ET
  assert.equal(daysSince(undefined, at("2026-10-12T02:54:00Z")), null);
  assert.equal(daysSince("2026-10-11T10:00:00Z", at("2026-10-12T02:54:00Z")), null);
  assert.equal(daysSince("2026-13-45", at("2026-10-12T02:54:00Z")), null);
});
