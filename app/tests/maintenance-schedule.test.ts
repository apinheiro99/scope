import { pgStmt } from "./support/pg-test-sql.ts";
// tests/maintenance-schedule.test.ts — Taiga SCOPE Story #285 (Issue #281):
// the daily backup schedule (01:00 on the server clock by default) and the
// bounded retention (3-day default). Temp databases and directories only; time is injected.
// The server/container clock is the only authority (Task #879): the process zone is pinned below.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";
import { createBackup, listBackups, type BackupResult } from "../src/maintenance/backup.ts";
import { pruneBackups } from "../src/maintenance/retention.ts";
import { MAX_ATTEMPTS, RETRY_MS, dayKey, evaluateDue, readScheduleState, runScheduleTick, scheduleStatus, type ScheduleState } from "../src/maintenance/schedule.ts";
import { acquireOperationLock } from "../src/maintenance/state.ts";
import { getBackupSettingsAsync as getBackupSettings, setBackupSettingsAsync as setBackupSettings, validateBackupSettingsPatch, type BackupSettings } from "../lib/runtime-settings-store.ts";
const priorTz = process.env.TZ;
process.env.TZ = "America/New_York";
// Operation events go to the shared logger; keep them (and the stdout mirror) out of the real logs/.
const logEnvBefore = { dir: process.env.SCOPE_LOG_DIR, stdout: process.env.SCOPE_LOG_STDOUT };
process.env.SCOPE_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "scope-maintenance-logs-"));
process.env.SCOPE_LOG_STDOUT = "0";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-maintenance-schedule-test-"));
const databases: Array<{ dispose(): Promise<void> }> = [];
try {
    let n = 0;
    const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
    const freshDir = (): string => path.join(tmp, `backups-${n++}`);
    async function freshDb(): Promise<string> {
        const db = await createIsolatedPostgresDatabase(`maintenance-schedule-${n++}`);
        databases.push(db);
        return db.url;
    }
    const iso = (s: string) => new Date(s);
    const base: BackupSettings = { autoEnabled: true, dailyTime: "01:00", retentionDays: 7, repairedKeys: [] };
    const fakeOk = (name = "backup-x.dump") => async (): Promise<BackupResult> => ({ ok: true, operation: {} as never, manifest: { name } as never });
    const fakeFail = async (): Promise<BackupResult> => ({ ok: false, operation: {} as never, error: "disk full" });
    // --- 1. configuration ---------------------------------------------------------
    {
        const file = await freshDb();
        const conn = new DbDriver(file);
        const s = await getBackupSettings(conn);
        check(s.autoEnabled && s.dailyTime === "01:00" && !("timezone" in s) && s.retentionDays === 3 && s.repairedKeys.length === 0, "defaults come from the canonical PostgreSQL baseline: automatic, 01:00 (server clock), 3 days, and no timezone field", JSON.stringify(s));
        await setBackupSettings(conn, { dailyTime: "03:30", retentionDays: 14, autoEnabled: false });
        const t = await getBackupSettings(conn);
        check(!t.autoEnabled && t.dailyTime === "03:30" && t.retentionDays === 14, "settings persist in the canonical store", JSON.stringify(t));
        const seeded = await getBackupSettings(conn);
        check(seeded.dailyTime === "03:30" && seeded.retentionDays === 14, "reading canonical defaults never overwrites an operator edit", JSON.stringify(seeded));
        check(validateBackupSettingsPatch({ dailyTime: "25:00" }) !== null && validateBackupSettingsPatch({ retentionDays: 0 }) !== null && validateBackupSettingsPatch({ retentionDays: 1.5 }) !== null && validateBackupSettingsPatch({ dailyTime: "01:00", retentionDays: 365 }) === null, "invalid time and retention are rejected; valid ones pass", "validation wrong");
        let threw = false;
        try {
            await setBackupSettings(conn, { retentionDays: 0 });
        }
        catch {
            threw = true;
        }
        check(threw, "an invalid patch is not written", "invalid patch written");
        await pgStmt(conn, "DELETE FROM runtime_settings WHERE key = 'backup_retention_days'").run();
        check(await pgStmt(conn, "SELECT 1 FROM runtime_settings WHERE key = 'system_timezone'").get() === undefined, "v77 removed system_timezone and the backup settings never recreate it", "system_timezone row present");
        const r = await getBackupSettings(conn);
        check(r.retentionDays === 3 && r.repairedKeys.length === 1 && r.repairedKeys.includes("backup_retention_days"), "a missing or invalid key is repaired from the seed and reported, never silent", JSON.stringify(r));
        check(r.dailyTime === "03:30", "repair touches only the broken keys", `dailyTime=${r.dailyTime}`);
        await conn.close();
    }
    // --- 2. due logic, time zone and DST -----------------------------------------
    {
        const empty: ScheduleState = { days: {} };
        check(!evaluateDue(iso("2026-10-11T04:59:00Z"), base, empty).due, "00:59 New York (EDT) is not due yet", "due too early");
        check(evaluateDue(iso("2026-10-11T05:00:00Z"), base, empty).due, "01:00 New York (EDT = 05:00Z) is due", "not due at 01:00 EDT");
        check(evaluateDue(iso("2026-01-15T06:00:00Z"), base, empty).due && !evaluateDue(iso("2026-01-15T05:59:00Z"), base, empty).due, "in winter 01:00 EST is 06:00Z", "EST offset wrong");
        // spring forward: 2026-03-08, clocks jump 02:00 -> 03:00; 01:00 exists once
        const spring = evaluateDue(iso("2026-03-08T06:00:00Z"), base, empty);
        check(spring.due && spring.scheduledFor === "2026-03-08T06:00:00.000Z" && evaluateDue(iso("2026-03-09T05:00:00Z"), base, empty).scheduledFor === "2026-03-09T05:00:00.000Z", "across spring-forward the slot stays 01:00 local (06:00Z, then 05:00Z)", JSON.stringify(spring));
        // a time that does not exist on spring-forward day still resolves to exactly one instant and runs once
        const ghost: BackupSettings = { ...base, dailyTime: "02:30" };
        const g1 = evaluateDue(iso("2026-03-08T09:00:00Z"), ghost, empty);
        const g2 = evaluateDue(iso("2026-03-08T20:00:00Z"), ghost, empty);
        check(g1.due && g1.scheduledFor === g2.scheduledFor && g1.day === g2.day, "a skipped local time (02:30 on spring-forward) is one stable slot for the day", `${g1.scheduledFor} vs ${g2.scheduledFor}`);
        // fall back: 2026-11-01, 01:00 happens twice (05:00Z and 06:00Z); one backup that day
        const done: ScheduleState = { days: {} };
        const a = evaluateDue(iso("2026-11-01T05:30:00Z"), base, done);
        check(a.due, "fall-back day: the first 01:xx is due", JSON.stringify(a));
        done.days[a.day] = { scheduledFor: a.scheduledFor, status: "completed", attempts: 1, lastAttemptAt: "2026-11-01T05:30:00Z", pid: 1, backupName: "b", error: null };
        check(!evaluateDue(iso("2026-11-01T06:30:00Z"), base, done).due && evaluateDue(iso("2026-11-01T06:30:00Z"), base, done).reason === "already-done", "fall-back day: the repeated 01:xx does not run a second backup", "ran twice on fall-back");
        check(dayKey(iso("2026-10-11T03:59:00Z")) === "2026-10-10", "the day key follows the server zone, not UTC", dayKey(iso("2026-10-11T03:59:00Z")));
        check(!evaluateDue(iso("2026-10-11T12:00:00Z"), { ...base, autoEnabled: false }, empty).due, "automatic backup off: never due", "ran while disabled");
    }
    // Fence admission is checked before any database-backed setting read.
    {
        let settingsRead = false;
        const outcome = await runScheduleTick({
            dbPath: "postgresql://invalid/should-not-be-opened",
            fenceActive: () => true,
            getSettings: () => { settingsRead = true; throw new Error("must not read settings while fenced"); },
        });
        check(outcome === "busy" && !settingsRead, "a maintenance fence stops the scheduler before it opens PostgreSQL", `outcome=${outcome} settingsRead=${settingsRead}`);
    }

    // --- 3. occurrence dedup, restart, missed run, failure and retry ---------------
    {
        const dir = freshDir();
        const file = await freshDb();
        let calls = 0;
        const ok = async () => { calls++; return fakeOk(`backup-${calls}.dump`)(); };
        const tick = (now: string, backup: (o: never) => Promise<BackupResult>, settings: BackupSettings = base) => runScheduleTick({ now: () => iso(now), getSettings: () => settings, dbPath: file, dir, backup: backup as never });
        check((await tick("2026-10-11T04:00:00Z", ok)) === "idle" && calls === 0, "before the slot nothing runs", "ran early");
        check((await tick("2026-10-11T11:00:00Z", ok)) === "completed" && calls === 1, "the process was down at 01:00: the missed backup runs once when it is back (catch-up)", `calls=${calls}`);
        check((await tick("2026-10-11T11:01:00Z", ok)) === "idle" && (await tick("2026-10-11T20:00:00Z", ok)) === "idle" && calls === 1, "ticks and restarts later the same day repeat nothing", `calls=${calls}`);
        check((await tick("2026-10-11T11:02:00Z", ok, { ...base, dailyTime: "00:10" })) === "idle" && calls === 1, "editing the time earlier after the day's backup ran does not run a second one", `calls=${calls}`);
        check((await tick("2026-10-12T05:00:00Z", ok)) === "completed" && calls === 2, "the next day's slot runs a new backup", `calls=${calls}`);
        const status = scheduleStatus(iso("2026-10-12T05:30:00Z"), base, readScheduleState(dir));
        check(status.nextRunAt === "2026-10-13T05:00:00.000Z" && status.today?.status === "completed", "next run is truthfully tomorrow's slot once today's is done", JSON.stringify(status));
        check(scheduleStatus(iso("2026-10-12T04:00:00Z"), base, { days: {} }).nextRunAt === "2026-10-12T05:00:00.000Z", "before the slot the next run is today's", "next run wrong before slot");
        check(scheduleStatus(iso("2026-10-12T04:00:00Z"), { ...base, autoEnabled: false }, { days: {} }).nextRunAt === null, "next run is null when automatic backup is off", "next run shown while off");
        // crash: a 'running' record left by another process is retried at once and counted
        const st = readScheduleState(dir);
        const day13 = dayKey(iso("2026-10-13T06:00:00Z"));
        st.days[day13] = { scheduledFor: "2026-10-13T05:00:00.000Z", status: "running", attempts: 1, lastAttemptAt: "2026-10-13T05:00:05Z", pid: 2 ** 22 + 1, backupName: null, error: null };
        fs.writeFileSync(path.join(dir, ".state", "schedule.json"), JSON.stringify(st));
        check((await tick("2026-10-13T05:01:00Z", ok)) === "completed" && readScheduleState(dir).days[day13].attempts === 2, "a run that died with its process is retried at once, counted as attempt 2", JSON.stringify(readScheduleState(dir).days[day13]));
        // failures: retried every RETRY_MS, at most MAX_ATTEMPTS, then left visibly failed
        let fails = 0;
        const bad = async () => { fails++; return fakeFail(); };
        const t0 = Date.parse("2026-10-14T05:00:00Z");
        const at = (ms: number) => new Date(t0 + ms).toISOString();
        check((await tick(at(0), bad)) === "failed" && fails === 1, "a failed backup is recorded as failed", `fails=${fails}`);
        check((await tick(at(RETRY_MS - 1000), bad)) === "idle" && fails === 1, "no retry before the retry interval", `fails=${fails}`);
        check((await tick(at(RETRY_MS + 1000), bad)) === "failed" && fails === 2, "retried after the interval", `fails=${fails}`);
        check((await tick(at(2 * RETRY_MS + 2000), bad)) === "failed" && fails === MAX_ATTEMPTS, `attempt ${MAX_ATTEMPTS} is the last`, `fails=${fails}`);
        check((await tick(at(3 * RETRY_MS + 5000), bad)) === "idle" && fails === MAX_ATTEMPTS, "after the maximum attempts it stays failed and visible, no endless retries", `fails=${fails}`);
        const rec = readScheduleState(dir).days[dayKey(iso(at(0)))];
        check(rec.status === "failed" && rec.error === "disk full" && rec.attempts === MAX_ATTEMPTS, "the failure and its cause are kept in the schedule state", JSON.stringify(rec));
        // a manual backup holding the fence: the scheduled attempt waits and is NOT counted
        const lock = acquireOperationLock({ operationId: "manual-in-flight", kind: "backup", origin: "manual" }, dir);
        const outcome = await runScheduleTick({ now: () => iso("2026-10-15T05:00:10Z"), getSettings: () => base, dbPath: file, dir });
        lock.release();
        check(outcome === "busy" && readScheduleState(dir).days[dayKey(iso("2026-10-15T05:00:10Z"))] === undefined, "concurrent manual backup: the scheduled run yields without using up an attempt", `outcome=${outcome}`);
        const real = await runScheduleTick({ now: () => iso("2026-10-15T05:01:10Z"), getSettings: () => base, dbPath: file, dir });
        check(real === "completed" && listBackups(dir).filter((e) => e.valid && e.manifest?.origin === "scheduled").length === 1, "once the fence is free the real scheduled backup is made (origin scheduled, in the manifest)", `outcome=${real}`);
    }
    // --- 4. retention -------------------------------------------------------------
    {
        const dir = freshDir();
        const file = await freshDb();
        const DAY = 24 * 60 * 60 * 1000;
        const now = new Date("2026-10-20T12:00:00Z");
        const ago = (ms: number) => new Date(now.getTime() - ms);
        const make = async (when: Date, extra: Partial<Parameters<typeof createBackup>[0]> = {}) => {
            const r = await createBackup({ dbPath: file, dir, origin: "manual", pollMs: 5, deps: { now: () => when }, ...extra });
            if (!r.ok)
                throw new Error(r.error);
            return r.manifest!.name;
        };
        const seed = await make(ago(40 * DAY), { origin: "seed", protectedArtifact: true });
        const old1 = await make(ago(30 * DAY));
        const old2 = await make(ago(8 * DAY));
        const edge = await make(ago(7 * DAY)); // exactly at the window: kept
        const justOver = await make(ago(7 * DAY + 5000)); // just past it: removed
        const recent = await make(ago(3 * DAY));
        const names = () => listBackups(dir).map((e) => e.name);
        const res = await createBackup({ dbPath: file, dir, origin: "scheduled", pollMs: 5, retentionDays: 7, deps: { now: () => now } });
        check(res.ok, "the backup that triggers retention succeeds", `backup failed: ${res.error}`);
        const left = names();
        check(!left.includes(old1) && !left.includes(old2) && !left.includes(justOver), "backups older than the window are removed (manual and scheduled alike)", `left: ${left}`);
        check(left.includes(edge) && left.includes(recent) && left.includes(res.manifest!.name), "a backup exactly at the boundary, recent ones and the new one are kept", `left: ${left}`);
        check(left.includes(seed), "the protected seed is never pruned, however old", `left: ${left}`);
        check(JSON.stringify([...res.operation.pruned].sort()) === JSON.stringify([old1, old2, justOver].sort()) && !fs.existsSync(path.join(dir, old1.replace(".dump", ".json"))), "the operation reports what was pruned and the manifests go with the artifacts", JSON.stringify(res.operation.pruned));
        // last good is never removed, even when it is the only one and old
        const dir3 = freshDir();
        await createBackup({ dbPath: file, dir: dir3, origin: "manual", pollMs: 5, deps: { now: () => ago(90 * DAY) } });
        const lone = pruneBackups(dir3, { retentionDays: 7, now });
        check(lone.deleted.length === 0 && listBackups(dir3).length === 1, "the last valid backup is kept even when it is older than the window", JSON.stringify(lone));
        // damaged and unknown files are never deleted; a symlink named like a backup is refused
        const dir4 = freshDir();
        const a = await createBackup({ dbPath: file, dir: dir4, origin: "manual", pollMs: 5, deps: { now: () => ago(30 * DAY) } });
        const damagedName = a.manifest!.name;
        fs.appendFileSync(path.join(dir4, damagedName), "tamper");
        await createBackup({ dbPath: file, dir: dir4, origin: "manual", pollMs: 5, deps: { now: () => ago(20 * DAY) } });
        fs.writeFileSync(path.join(dir4, "notes.txt"), "keep me");
        const outside = path.join(tmp, "outside-target.dump");
        fs.writeFileSync(outside, "do not delete");
        fs.symlinkSync(outside, path.join(dir4, "backup-20250101-000000.dump"));
        await createBackup({ dbPath: file, dir: dir4, origin: "manual", pollMs: 5, retentionDays: 7, deps: { now: () => now } });
        check(fs.existsSync(path.join(dir4, damagedName)) && fs.existsSync(path.join(dir4, "notes.txt")) && fs.existsSync(outside) && fs.existsSync(path.join(dir4, "backup-20250101-000000.dump")), "damaged artifacts, unknown files and symlinks (and their targets) are never deleted", `files: ${fs.readdirSync(dir4)}`);
    }
}
finally {
    await Promise.all(databases.map((db) => db.dispose().catch(() => {})));
    fs.rmSync(tmp, { recursive: true, force: true });
    const logDir = process.env.SCOPE_LOG_DIR;
    for (const [k, v] of [["SCOPE_LOG_DIR", logEnvBefore.dir], ["SCOPE_LOG_STDOUT", logEnvBefore.stdout]] as const) {
        if (v === undefined)
            delete process.env[k];
        else
            process.env[k] = v;
    }
    if (logDir && logDir !== logEnvBefore.dir)
        fs.rmSync(logDir, { recursive: true, force: true });
    if (priorTz === undefined)
        delete process.env.TZ;
    else
        process.env.TZ = priorTz;
}
