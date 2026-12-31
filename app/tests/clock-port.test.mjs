import { DbDriver } from "../src/db/driver.ts";
import { pgStmt } from "./support/pg-test-sql.ts";
// tests/clock-port.test.mjs — ClockPort determinism + UTC contract
// (Taiga SCOPE Story #3 Task #18, ADR-0031).
import { pass, fail } from './helpers.mjs';
import { systemClock, fixedClock } from '../lib/clock-port.mjs';
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// --- systemClock returns a real, UTC-suffixed ISO-8601 instant ---
{
    const now = systemClock.nowIso();
    if (ISO_UTC_RE.test(now)) {
        pass(`clock-port: systemClock.nowIso() returns ISO-8601 UTC ("${now}")`);
    }
    else {
        fail(`clock-port: systemClock.nowIso() did not return ISO-8601 UTC, got "${now}"`);
    }
}
// --- fixedClock is deterministic across repeated calls ---
{
    const frozen = fixedClock('2026-03-05T10:00:00.000Z');
    const a = frozen.nowIso();
    const b = frozen.nowIso();
    if (a === b && a === '2026-03-05T10:00:00.000Z') {
        pass('clock-port: fixedClock() returns the same frozen instant on every call');
    }
    else {
        fail(`clock-port: fixedClock() was not deterministic (got "${a}" then "${b}")`);
    }
}
// --- fixedClock normalizes an input given in a non-UTC offset to UTC ---
{
    // 2026-03-05T10:00:00-03:00 is 2026-03-05T13:00:00.000Z
    const frozen = fixedClock('2026-03-05T10:00:00-03:00');
    const iso = frozen.nowIso();
    if (iso === '2026-03-05T13:00:00.000Z') {
        pass('clock-port: fixedClock() normalizes a non-UTC input to UTC');
    }
    else {
        fail(`clock-port: fixedClock() did not normalize to UTC, got "${iso}"`);
    }
}
// --- End-to-end: an injected fixed clock produces a deterministic,
// UTC-stored (TEXT) timestamp in a real store round-trip. This is the
// Acceptance/Evidence requirement: "a test injects a fixed clock and
// asserts a deterministic timestamp." Uses its own inline table (not a
// production store — lib/job-liveness-store.ts was retired entirely,
// Taiga SCOPE Story #9 / Task #38) purely as a generic ClockPort-consuming
// insert/read round-trip. ---
{
    const db = new DbDriver(':memory:');
    await db.exec(`
    CREATE TABLE clock_probe (
      id TEXT PRIMARY KEY, checked_at TEXT NOT NULL
    );
  `);
    const frozen = fixedClock('2026-01-15T00:00:00.000Z');
    await pgStmt(db, 'INSERT INTO clock_probe (id, checked_at) VALUES (?, ?)').run('probe-1', frozen.nowIso());
    const row = await pgStmt(db, 'SELECT checked_at, pg_typeof(checked_at)::text AS t FROM clock_probe WHERE id = ?').get('probe-1');
    if (row?.checked_at === '2026-01-15T00:00:00.000Z' && ISO_UTC_RE.test(row.checked_at) && row.t === 'text') {
        pass('clock-port: store round-trip with an injected fixed clock persists a deterministic ISO-8601 UTC timestamp as TEXT');
    }
    else {
        fail(`clock-port: store round-trip did not produce the expected deterministic UTC TEXT timestamp (got ${JSON.stringify(row)})`);
    }
    await db.close();
}
// --- Cross-timezone stability: the same fixedClock instant round-trips
// identically regardless of the process's local TZ (ADR-0031: "every
// persisted timestamp is ISO-8601 UTC"). We cannot re-exec with a different
// TZ mid-suite, but toISOString() is defined to always render UTC — this
// asserts that contract directly against a set of offsets a local TZ could
// plausibly be. ---
{
    const cases = [
        ['2026-06-20T23:30:00+09:00', '2026-06-20T14:30:00.000Z'], // Tokyo
        ['2026-06-20T23:30:00-03:00', '2026-06-21T02:30:00.000Z'], // Sao Paulo
        ['2026-06-20T23:30:00Z', '2026-06-20T23:30:00.000Z'], // UTC itself
    ];
    const allOk = cases.every(([input, expected]) => fixedClock(input).nowIso() === expected);
    if (allOk) {
        pass('clock-port: fixedClock() normalizes multiple source offsets to the same UTC instant consistently');
    }
    else {
        fail('clock-port: fixedClock() offset normalization was inconsistent across timezones');
    }
}
