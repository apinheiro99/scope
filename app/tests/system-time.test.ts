// tests/system-time.test.ts — Taiga SCOPE Task #879: SCOPE has no timezone configuration. The server/container OS clock
// (the process zone, TZ) is the only authority for the operational day, wall clocks and stamps. Pure module: no database, no cache.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pass, fail } from './helpers.mjs';
const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
const SRC = new URL('../src/system-time.ts', import.meta.url).href;
/** Runs `expr` (module exports in scope as `m`) in a child whose process zone is `tz`, with no database at all. */
function inZone(tz: string, expr: string): string {
    const code = `import * as m from ${JSON.stringify(SRC)}; process.stdout.write(String(${expr}));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { PATH: process.env.PATH ?? '', TZ: tz, SCOPE_DB: '/nonexistent/never-opened.db' }, encoding: 'utf8' });
    return r.status === 0 ? r.stdout : `ERR:${r.stderr.split('\n')[0]}`;
}
const I = "Date.parse('2026-10-12T02:54:00.123Z')";
check(inZone('America/New_York', `m.systemDay(${I})`) === '2026-10-11', 'New York process: 02:54Z on 10-12 is 22:54 on 10-11', inZone('America/New_York', `m.systemDay(${I})`));
check(inZone('Asia/Tokyo', `m.systemDay(${I})`) === '2026-10-12', 'Tokyo process (same code): the same instant is 10-12', inZone('Asia/Tokyo', `m.systemDay(${I})`));
check(inZone('America/New_York', `m.systemTimestamp(${I})`) === '2026-10-11T22:54:00.123-04:00', 'stamp carries the real offset of the process zone (-04:00)', inZone('America/New_York', `m.systemTimestamp(${I})`));
check(inZone('Asia/Tokyo', `m.systemTimestamp(${I})`) === '2026-10-12T11:54:00.123+09:00', 'Tokyo stamp is +09:00', inZone('Asia/Tokyo', `m.systemTimestamp(${I})`));
check(inZone('America/New_York', "m.systemTimestamp(Date.parse('2026-01-15T12:00:00Z'))") === '2026-01-15T07:00:00.000-05:00', 'DST is the OS runtime\'s business: -05:00 in winter', 'winter');
check(inZone('America/New_York', "m.systemWallClockToInstant('2026-10-12', 9, 0)") === String(Date.parse('2026-10-12T13:00:00Z')), '09:00 wall clock in New York is 13:00Z', 'wall');
check(inZone('Asia/Tokyo', "m.systemWallClockToInstant('2026-10-12', 9, 0)") === String(Date.parse('2026-10-12T00:00:00Z')), '09:00 wall clock in Tokyo is 00:00Z', 'wall tokyo');
const nyDay = (iso: string) => inZone('America/New_York', `m.systemDay(Date.parse('${iso}'))`);
check(nyDay('2026-10-12T03:59:59Z') === '2026-10-11' && nyDay('2026-10-12T04:00:00Z') === '2026-10-12', 'the day changes at server-local midnight, not at midnight UTC', 'boundary');
check(nyDay('2026-11-02T04:59:59Z') === '2026-11-01' && nyDay('2026-11-02T05:00:00Z') === '2026-11-02', 'DST fall-back day (25 hours) ends at 05:00Z', 'fall-back');
check(nyDay('2026-03-09T03:59:59Z') === '2026-03-08' && nyDay('2026-03-09T04:00:00Z') === '2026-03-09', 'DST spring-forward day (23 hours) ends at 04:00Z', 'spring-forward');
const priorTz = process.env.TZ;
process.env.TZ = 'America/New_York';
try {
    const m = await import('../src/system-time.ts');
    check(m.systemToday(new Date('2026-10-12T02:54:00Z')) === '2026-10-11', 'systemToday takes an injectable instant', 'systemToday');
    check(m.calendarDaysBetween('2026-10-11', '2026-10-12') === 1 && m.calendarDaysBetween('2026-11-01', '2026-11-02') === 1 && m.calendarDaysBetween('2026-10-04', '2026-10-11') === 7, 'calendar day differences ignore DST lengths', 'calendarDaysBetween');
    check(m.addCalendarDays('2026-10-31', 1) === '2026-11-01' && m.addCalendarDays('2026-03-01', -1) === '2026-02-28' && m.addCalendarDays('2026-13-01', 1) === null, 'calendar day arithmetic is real calendar arithmetic; invalid dates give null', 'addCalendarDays');
    check(m.calendarDaysBetween('2026-02-30', '2026-03-01') === null, 'a date that does not exist is rejected, not rolled over', 'invalid date');
    // Pure by construction: no database, no cache, no timezone setting, no hard-coded zone.
    const body = readFileSync(new URL('../src/system-time.ts', import.meta.url), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join('\n');
    check(!/runtime_settings|system_timezone|America\/New_York|timeZone\s*:/.test(body), 'src/system-time.ts has no database read, setting or hard-coded zone', 'impure');
}
finally {
    if (priorTz === undefined)
        delete process.env.TZ;
    else
        process.env.TZ = priorTz;
}
