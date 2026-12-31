import { pgStmt } from "./support/pg-test-sql.ts";
// tests/scheduler-daily-catchup.test.ts — Taiga SCOPE Story #801 / Task #804 (Issue #797): the ONE daily catch-up rule, proven with a frozen/moving clock.
// Policy (ADR-0035 + GPT Preflight): daily catch-up is COALESCED. On startup/restart at most one overdue VALID daily occurrence runs; scheduled_for is the
// most recent daily instant that has actually passed, never a future one; a disabled period or schedule edit manufactures no debt; next_run stays derived.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { claimOccurrence, recoverOrphanedOccurrences } from '../lib/scheduler-occurrence-store.ts';
import { computeCurrentOccurrenceAt, computeLatestDailyOccurrenceAt, computeNextRun, isRunDue } from '../lib/scheduler-time.ts';
import { getRuntimeSettingsAsync, setSchedulerJobSchedule } from '../lib/runtime-settings-store.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-daily-catchup-'));
const ENV_KEYS = ['SCOPE_TRACKER', 'SCOPE_TRACKER_DB', 'SCOPE_DB', 'TZ'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.SCOPE_TRACKER = join(dir, 'applications.md');
process.env.SCOPE_TRACKER_DB = join(dir, 'tracker.db');
process.env.SCOPE_DB = join(dir, 'scope-test');
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)
// 09:00 America/New_York in October (EDT, UTC-4) = 13:00Z.
const cfg = (validSince?: string | null) => ({ mode: 'daily' as const, dailyTime: '09:00', timezone: 'America/New_York', validSince });
const at = (day: number, hhmmZ: string) => new Date(`2026-10-${String(day).padStart(2, '0')}T${hhmmZ}:00.000Z`);
const iso = (d: Date) => d.toISOString();
/** One scheduler tick at `now`: the exact gate every scheduler runs (isRunDue -> computeCurrentOccurrenceAt -> claim). Returns the claimed instant or null. */
async function tick(db: DbDriver, job: string, now: Date, c: ReturnType<typeof cfg>): Promise<string | null> {
    if (!isRunDue(now, c))
        return null;
    const scheduledFor = iso(computeCurrentOccurrenceAt(now, c));
    return (await claimOccurrence(db, { jobKey: job, scheduledFor, runId: `run-${scheduledFor}` })) ? scheduledFor : null;
}
try {
    const db = new DbDriver(join(dir, 'c.db'));
    const count = async (job: string) => (await db.query('SELECT 1 FROM scheduler_occurrences WHERE job_key = ?', [job])).length;
    console.log('\nstartup before today\'s daily time');
    const early = at(21, '12:00'); // 08:00 ET, one hour before 09:00 ET
    check(iso(computeCurrentOccurrenceAt(early, cfg())) === '2026-10-20T13:00:00.000Z' && computeCurrentOccurrenceAt(early, cfg()).getTime() <= early.getTime(), 'the named occurrence is yesterday\'s 09:00 ET: never today\'s future instant');
    check(!isRunDue(early, cfg('2026-10-21T11:00:00.000Z')), 'enabled this morning (after yesterday\'s instant): no debt, nothing runs early');
    check(isRunDue(early, cfg('2026-10-19T00:00:00.000Z')), 'with yesterday\'s instant valid and unclaimed it is the one overdue occurrence');
    console.log('\nstartup after today\'s daily time (same-day miss)');
    const late = at(21, '19:00'); // 15:00 ET
    check(iso(computeCurrentOccurrenceAt(late, cfg())) === '2026-10-21T13:00:00.000Z' && isRunDue(late, cfg('2026-10-20T00:00:00.000Z')), 'today\'s overdue occurrence is due once');
    check((await tick(db, 'rank', late, cfg('2026-10-20T00:00:00.000Z'))) === '2026-10-21T13:00:00.000Z' && (await tick(db, 'rank', new Date(late.getTime() + 60000), cfg('2026-10-20T00:00:00.000Z'))) === null && (await count('rank')) === 1, 'a duplicate restart/tick after the claim runs nothing (unique occurrence identity)');
    console.log('\nmulti-day downtime is coalesced, never replayed');
    // last claim was 10-19 09:00 ET; the scheduler is down until 10-24 15:00 ET (five missed days)
    await claimOccurrence(db, { jobKey: 'scan', scheduledFor: '2026-10-19T13:00:00.000Z', runId: 'last-before-downtime' });
    const back = at(24, '19:00');
    const c = cfg('2026-10-01T00:00:00.000Z');
    const first = await tick(db, 'scan', back, c);
    check(first === '2026-10-24T13:00:00.000Z', 'after five days down the single catch-up is the latest passed instant (10-24), not 10-20..10-23');
    check((await tick(db, 'scan', new Date(back.getTime() + 5 * 60000), c)) === null && (await count('scan')) === 2, 'only ONE new occurrence exists after the downtime (plus the pre-downtime one)');
    check(iso(computeNextRun(back, c)) === '2026-10-25T13:00:00.000Z', 'normal scheduling resumes at the next derived daily instant');
    check((await tick(db, 'scan', at(25, '13:00'), c)) === '2026-10-25T13:00:00.000Z', 'and the next day runs normally at its instant');
    console.log('\none-day downtime');
    await claimOccurrence(db, { jobKey: 'discovery', scheduledFor: '2026-10-19T13:00:00.000Z', runId: 'before' });
    check((await tick(db, 'discovery', at(21, '19:00'), cfg('2026-10-01T00:00:00.000Z'))) === '2026-10-21T13:00:00.000Z' && (await count('discovery')) === 2, 'one missed day gives one catch-up (no replay of 10-20)');
    console.log('\na disabled period or schedule edit manufactures no debt');
    check(!isRunDue(at(24, '19:00'), cfg('2026-10-24T14:00:00.000Z')), 'turned on after the latest passed instant: nothing is owed');
    check(isRunDue(at(24, '19:00'), cfg('2026-10-24T12:00:00.000Z')), 'turned on before it: that instant is valid');
    check(!isRunDue(at(24, '19:00'), cfg('not-a-date')), 'validity that cannot be proven fails toward no fabricated debt');
    console.log('\ncomposition with Task #803 recovery');
    await claimOccurrence(db, { jobKey: 'gmail-intake', scheduledFor: '2026-10-22T13:00:00.000Z', runId: 'crashed' });
    await db.exec("UPDATE scheduler_occurrences SET started_at = '2026-10-01T00:00:00.000Z' WHERE job_key = 'gmail-intake'");
    await recoverOrphanedOccurrences(db, { jobKey: 'gmail-intake', isLive: () => false });
    const afterRecovery = JSON.stringify(await db.query("SELECT * FROM scheduler_occurrences WHERE job_key = 'gmail-intake'"));
    check((await tick(db, 'gmail-intake', at(22, '19:00'), cfg('2026-10-01T00:00:00.000Z'))) === null && JSON.stringify(await db.query("SELECT * FROM scheduler_occurrences WHERE job_key = 'gmail-intake'")) === afterRecovery, 'a recovered (failed) occurrence is not reinterpreted as unclaimed: no second row for that scheduled_for');
    check((await tick(db, 'gmail-intake', at(23, '19:00'), cfg('2026-10-01T00:00:00.000Z'))) === '2026-10-23T13:00:00.000Z', 'the following day runs normally');
    console.log('\nnext_run stays derived');
    const cols = (await db.query<{
        name: string;
    }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scheduler_jobs' ORDER BY ordinal_position")).map((x) => x.name);
    check(!cols.includes('next_run') && !cols.some((n) => /valid_since|due/.test(n)), 'scheduler_jobs has no next_run or validity column: both are derived on every read');
    console.log('\ndaylight-saving boundary');
    const fall = { mode: 'daily' as const, dailyTime: '09:00', timezone: 'America/New_York' };
    const afterFallBack = new Date('2026-11-01T12:30:00.000Z'); // 07:30 EST on the fall-back day (before 09:00 EST)
    check(iso(computeLatestDailyOccurrenceAt(afterFallBack, fall)) === '2026-10-31T13:00:00.000Z', 'before 09:00 EST on 11-01 the latest instant is 10-31 09:00 EDT (13:00Z)');
    check(iso(computeLatestDailyOccurrenceAt(new Date('2026-11-01T15:00:00.000Z'), fall)) === '2026-11-01T14:00:00.000Z', 'after it the latest instant is 11-01 09:00 EST (14:00Z)');
    console.log('\nthe validity input is derived from canonical state');
    const raw = new DbDriver(join(dir, 'c.db'));
    const s1 = await getRuntimeSettingsAsync(raw) as Record<string, unknown>;
    const enabledAt = String(s1.rankDesiredChangedAt);
    const sched = String((await raw.query<{ u: string }>("SELECT updated_at AS u FROM scheduler_jobs WHERE job_key = 'rank'"))[0]?.u ?? '');
    check(s1.rankScheduleValidSince === new Date(Math.max(Date.parse(enabledAt), Date.parse(sched))).toISOString(), 'rankScheduleValidSince = the later of the desired-state change and the last schedule write');
    await new Promise((r) => setTimeout(r, 15));
    await setSchedulerJobSchedule(raw, 'rank', { mode: 'daily', dailyTime: '10:00' });
    const s2 = await getRuntimeSettingsAsync(raw) as Record<string, unknown>;
    check(Date.parse(String(s2.rankScheduleValidSince)) > Date.parse(String(s1.rankScheduleValidSince)), 'editing the schedule moves the validity forward (the edit creates no missed past occurrences)');
    await raw.close();
    console.log('\nan idempotent save never erases real catch-up debt (GPT #804 blocker)');
    {
        const clk = (t: string) => ({ nowIso: () => t, now: () => new Date(t) }) as never;
        await setSchedulerJobSchedule(db, 'rank', { enabled: true, mode: 'daily', dailyTime: '09:00' }, clk('2026-10-20T10:00:00.000Z'));
        const validSince = async () => String((await getRuntimeSettingsAsync(db)).rankScheduleValidSince);
        const v0 = await validSince();
        const now = at(21, '19:00'); // 15:00 ET: today's 09:00 ET occurrence is overdue and unclaimed
        const dueAt = (v: string) => isRunDue(now, cfg(v));
        check(dueAt(v0), 'baseline: the overdue daily occurrence is due');
        await setSchedulerJobSchedule(db, 'rank', { enabled: true, mode: 'daily', dailyTime: '09:00' }, clk('2026-10-21T14:00:00.000Z')); // 10:00 ET, nothing changes
        const v1 = await validSince();
        check(v1 === v0 && dueAt(v1), 'a no-op PATCH (same enabled, same schedule) leaves validity unchanged: the occurrence stays due');
        await setSchedulerJobSchedule(db, 'rank', { dailyTime: '09:00' }, clk('2026-10-21T14:30:00.000Z'));
        check((await validSince()) === v0, 'a PATCH restating only the same daily time also leaves validity unchanged');
        await setSchedulerJobSchedule(db, 'rank', { dailyTime: '08:30' }, clk('2026-10-21T15:00:00.000Z'));
        const v2 = await validSince();
        check(v2 === '2026-10-21T15:00:00.000Z' && !dueAt(v2), 'a real schedule edit after the old due instant moves validity forward: no debt under the old schedule');
        await setSchedulerJobSchedule(db, 'rank', { enabled: false }, clk('2026-10-21T16:00:00.000Z'));
        await setSchedulerJobSchedule(db, 'rank', { enabled: true }, clk('2026-10-21T17:00:00.000Z'));
        const v3 = await validSince();
        check(v3 === '2026-10-21T17:00:00.000Z' && !dueAt(v3), 'a real OFF -> ON transition moves desired validity forward: no disabled-period debt');
    }
    console.log('\nthe four daily-capable schedulers share the rule');
    for (const f of ['gmail-intake-scheduler', 'scan-scheduler', 'rank-scheduler', 'discovery-scheduler']) {
        const src = readFileSync(join(ROOT, 'src', `${f}.ts`), 'utf8');
        check(/mode: "daily"[^\n]*validSince: settings\.\w+ScheduleValidSince/.test(src) && /isRunDue\(now, timeConfig\)/.test(src) && /computeCurrentOccurrenceAt\(now, timeConfig\)/.test(src), `${f}: builds the daily config with validSince and uses the shared isRunDue / computeCurrentOccurrenceAt`);
    }
    await db.close();
}
finally {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined)
            delete process.env[k];
        else
            process.env[k] = savedEnv[k];
    }
    rmSync(dir, { recursive: true, force: true });
}
