// tests/maintenance-oplog.test.ts — Taiga SCOPE Story #309 (Issues #305/#304):
// a backup/restore operation can be rebuilt from its structured log events
// alone, by operation_id, and the shared logging path stays best-effort and
// redacted. Everything runs on temp databases, temp backup dirs and temp log
// dirs; the real logs/ and PostgreSQL test database are never touched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import { claimOccurrence, markFinished } from "../lib/scheduler-occurrence-store.ts";
import { restoreBackup, RestoreRefusedError } from "../src/maintenance/restore.ts";
import { createBackup, listBackups } from "../src/maintenance/backup.ts";
import { MaintenanceBusyError, acquireOperationLock } from "../src/maintenance/state.ts";
import { writeLogLineSafe, DEFAULT_POLICY } from "../src/logger.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-maintenance-oplog-test-"));
const savedEnv = { SCOPE_LOG_DIR: process.env.SCOPE_LOG_DIR, SCOPE_LOG_STDOUT: process.env.SCOPE_LOG_STDOUT };
process.env.SCOPE_LOG_STDOUT = "0";
let n = 0;
const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
type Ev = Record<string, any>;
function freshLogDir(): string {
    const dir = path.join(tmp, `logs-${n++}`);
    process.env.SCOPE_LOG_DIR = dir;
    return dir;
}
function events(logDir: string, opId?: string): Ev[] {
    const files = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((f) => /^maintenance-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort() : [];
    const lines = files.flatMap((f) => fs.readFileSync(path.join(logDir, f), "utf8").split("\n").filter(Boolean));
    const all = lines.map((l) => JSON.parse(l) as Ev); // throws if any line is not valid JSON
    return opId ? all.filter((e) => e.operation_id === opId) : all;
}
const names = (evs: Ev[]) => evs.map((e) => e.event);
const inOrder = (got: string[], want: string[]) => {
    let at = -1;
    return want.every((w) => (at = got.indexOf(w, at + 1)) !== -1);
};
const postgresDatabases: { dispose(): Promise<void> }[] = [];
async function freshDb(): Promise<{
    file: string;
    db: DbDriver;
}> {
    const isolated = await createIsolatedPostgresDatabase(`maintenance-oplog-${n++}`);
    postgresDatabases.push(isolated);
    const file = isolated.url;
    const db = new DbDriver(file);
    await db.exec("UPDATE runtime_modules SET desired = 'on' WHERE module_key = 'gmail-intake'");
    return { file, db };
}
const freshDir = (): string => path.join(tmp, `backups-${n++}`);
const fast = { pollMs: 5 };
// --- 1. shared path: contract, levels, redaction, best-effort, mirror ---------
{
    const logDir = path.join(tmp, "logs-contract");
    const SECRET = "Bearer synthetic-not-a-real-token-0123456789";
    const base = { logDir, component: "maintenance", service: "scope-maintenance", runId: "op-1", operationId: "op-1" };
    writeLogLineSafe({ ...base, level: "INFO", event: "x.started", phase: "p", status: "started", jobId: "job-1", message: "m", metadata: { access_token: "not-a-synthetic-secret", note: SECRET } }, { mirror: false });
    writeLogLineSafe({ ...base, level: "ERROR", event: "x.failed", status: "failed", durationMs: 12.6, error: new Error(`boom ${SECRET}`) }, { mirror: false });
    const skipped = writeLogLineSafe({ ...base, level: "INFO", event: "x.quiet", policy: { ...DEFAULT_POLICY, level: "WARN" } }, { mirror: false });
    const evs = events(logDir);
    check(evs.length === 2 && evs[0].operation_id === "op-1" && evs[0].runId === "op-1" && evs[0].job_id === "job-1" && evs[0].event === "x.started" && evs[0].phase === "p" && evs[0].service === "scope-maintenance", "events are valid JSONL carrying the canonical fields", `events: ${JSON.stringify(evs)}`);
    check(evs[1].duration_ms === 13 && evs[1].status === "failed" && evs[1].error?.message?.includes("boom"), "duration_ms and a sanitized error are recorded", `failed event: ${JSON.stringify(evs[1])}`);
    check(skipped === null && evs.length === 2, "the configured level filters events below it", "a filtered event was written");
    const raw = fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), "utf8")).join("");
    check(!raw.includes("not-a-synthetic-secret") && !raw.includes("synthetic-not-a-real-token"), "credential-shaped keys and values never reach disk", "a synthetic secret was written in the clear");
    const blocker = path.join(tmp, "not-a-directory");
    fs.writeFileSync(blocker, "x");
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    let threw = false;
    let r: unknown = "unset";
    try {
        r = writeLogLineSafe({ ...base, logDir: path.join(blocker, "sub"), level: "INFO", event: "x" }, { mirror: false });
        writeLogLineSafe({ ...base, logDir: path.join(blocker, "sub"), level: "INFO", event: "x" }, { mirror: false });
    }
    catch {
        threw = true;
    }
    finally {
        console.error = origErr;
    }
    check(!threw && r === null && errors.length === 1, "an unusable log directory never throws and warns once", `threw=${threw} r=${String(r)} warnings=${errors.length}`);
    const out: string[] = [];
    const origLog = console.log;
    console.error = (...a: unknown[]) => void out.push(`E:${a.join(" ")}`);
    console.log = (...a: unknown[]) => void out.push(`O:${a.join(" ")}`);
    try {
        writeLogLineSafe({ ...base, level: "INFO", event: "mirror.info" }, { mirror: true });
        writeLogLineSafe({ ...base, level: "WARN", event: "mirror.warn" }, { mirror: true });
    }
    finally {
        console.log = origLog;
        console.error = origErr;
    }
    check(out.length === 2 && out[0].startsWith("O:") && out[0].includes("mirror.info") && out[1].startsWith("E:") && out[1].includes("mirror.warn"), "the mirror prints INFO to stdout and WARN+ to stderr, as JSON", `mirror: ${JSON.stringify(out)}`);
    check(events(logDir).length === 4, "the file stays the durable history when the mirror is on", "file history incomplete");
}
// --- 2. quiet backup: the whole lifecycle is reconstructible ------------------
{
    const logDir = freshLogDir();
    const { file, db } = await freshDb();
    const dir = freshDir();
    const res = await createBackup({ dbPath: file, dir, origin: "scheduled", jobId: "backup-schedule:2026-10-11", ...fast });
    const id = res.operation.id;
    const evs = events(logDir, id);
    const got = names(evs);
    const want = [
        "operation.requested", "fence.acquired", "admission.blocked", "operation.started", "workers.discovered", "drain.started",
        "quiescence.probe", "quiescence.probe", "quiescence.confirmed", "drain.completed", "snapshot.started", "snapshot.created",
        "integrity.checked", "artifact.published", "manifest.written", "workers.resumed",
        "fence.released", "operation.completed",
    ];
    check(res.ok && inOrder(got, want), "a backup leaves every lifecycle event, in order, under one operation_id", `events: ${got.join(", ")}`);
    check(evs.every((e) => e.runId === id && e.job_id === "backup-schedule:2026-10-11" && e.service === "scope-maintenance") && res.manifest!.operationId === id, "the same id is on the lock/state, the manifest and every event (plus the scheduled occurrence)", "ids differ across events");
    const found = evs.find((e) => e.event === "workers.discovered")!;
    check(found.metadata.running.length === 0 && found.metadata.disabled.includes("scan") && found.metadata.enabled.includes("gmail-intake"), "workers found are explicit: none running, scan disabled, gmail-intake enabled", `workers.discovered: ${JSON.stringify(found.metadata)}`);
    check(!got.includes("drain.worker.finished") && !got.includes("drain.waiting") && evs.find((e) => e.event === "drain.completed")!.metadata.waitedForWorkers === false, "with no worker there is no worker-drained event, only the fact that nothing was waited for", `events: ${got.join(", ")}`);
    const q = evs.find((e) => e.event === "quiescence.confirmed")!;
    check(q.metadata.occurrencesRunning === 0 && q.metadata.jobProcesses === 0 && q.metadata.dbHolders === 0, "writer quiescence is recorded with its evidence", `quiescence: ${JSON.stringify(q.metadata)}`);
    const integrity = evs.find((e) => e.event === "integrity.checked")!;
    check(integrity.status === "completed" && integrity.metadata.rowCountsMatchSource === true && integrity.metadata.foreignKeyViolations === 0 && res.manifest!.sha256.length === 64, "scratch restore integrity and the published checksum are recorded", `integrity: ${JSON.stringify(integrity.metadata)}`);
    const resumed = evs.find((e) => e.event === "workers.resumed")!;
    check(resumed.metadata.stillDisabled.includes("scan") && resumed.metadata.enabledAfter.join() === resumed.metadata.enabledBefore.join() && resumed.metadata.drift.length === 0, "resume to the previous state is recorded (disabled stays disabled, no drift)", `resumed: ${JSON.stringify(resumed.metadata)}`);
    const done = evs.find((e) => e.event === "operation.completed")!;
    check(typeof done.duration_ms === "number" && evs.filter((e) => e.event === "phase.completed").every((e) => typeof e.duration_ms === "number") && evs.some((e) => e.event === "phase.completed" && e.phase === "waiting-for-workers"), "operation and per-phase durations are present", "missing durations");
    check(evs.every((e, i) => i === 0 || e.ts >= evs[i - 1].ts), "timestamps never go backwards", "timestamps out of order");
    await db.close();
}
// --- 3. a running worker is waited for and a concurrent attempt is refused ----
{
    const logDir = freshLogDir();
    const { file, db } = await freshDb();
    const dir = freshDir();
    const at = new Date().toISOString();
    await claimOccurrence(db, { jobKey: "gmail-intake", scheduledFor: at, runId: "run-in-flight" });
    const first = createBackup({ dbPath: file, dir, origin: "manual", ...fast });
    await new Promise((r) => setTimeout(r, 80));
    let busy: unknown = null;
    try {
        await createBackup({ dbPath: file, dir, origin: "scheduled", ...fast });
    }
    catch (e) {
        busy = e;
    }
    const holderId = (busy as MaintenanceBusyError | null)?.lock?.operationId;
    // Deterministic handoff: do not finish the synthetic worker until the backup has actually observed it and entered the wait.
    // A fixed sleep races fast machines and can turn this test into "worker discovered, then already gone before drain".
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline && !events(logDir, holderId ?? undefined).some((e) => e.event === "drain.waiting")) {
        await new Promise((r) => setTimeout(r, 20));
    }
    await markFinished(db, { jobKey: "gmail-intake", scheduledFor: at, exitCode: 0 });
    const res = await first;
    const evs = events(logDir, res.operation.id);
    const got = names(evs);
    check(busy instanceof MaintenanceBusyError && holderId === res.operation.id, "the concurrent attempt is refused and names the operation holding the fence", `busy=${String(busy)}`);
    const refused = events(logDir).find((e) => e.event === "fence.acquire.refused");
    check(!!refused && refused.operation_id !== res.operation.id && refused.metadata.heldBy === res.operation.id && refused.status === "failed", "the refusal is logged with the holder's operation id", `refusal: ${JSON.stringify(refused)}`);
    const found = evs.find((e) => e.event === "workers.discovered")!;
    check(found.metadata.running.some((r: Ev) => r.job === "gmail-intake" && r.runId === "run-in-flight"), "the running worker is recorded when discovered", `workers.discovered: ${JSON.stringify(found.metadata)}`);
    check(res.ok && inOrder(got, ["drain.started", "drain.waiting", "drain.worker.finished", "quiescence.confirmed", "drain.completed", "snapshot.started"]) && evs.find((e) => e.event === "drain.completed")!.metadata.waitedForWorkers === true, "the drain shows the wait, the worker finishing, then quiescence, before the snapshot", `events: ${got.join(", ")}`);
    await db.close();
}
// --- 4. failure: stage, sanitized cause, fence released before the verdict ----
{
    const logDir = freshLogDir();
    const { file, db } = await freshDb();
    const dir = freshDir();
    const res = await createBackup({
        dbPath: file, dir, origin: "manual", ...fast,
        whileFenced: async () => { throw Object.assign(new Error("ENOSPC: no space left on device (Bearer synthetic-not-a-real-token-0123456789)"), { code: "ENOSPC" }); },
    });
    const evs = events(logDir, res.operation.id);
    const got = names(evs);
    const failed = evs.find((e) => e.event === "operation.failed")!;
    check(!res.ok && !got.includes("operation.completed") && !!failed && failed.status === "failed" && failed.level === "ERROR", "a failed fenced maintenance task logs operation.failed and never completed", `events: ${got.join(", ")}`);
    check(String(failed.error?.message).includes("ENOSPC") && !JSON.stringify(evs).includes("synthetic-not-a-real-token"), "the failure cause is kept and the credential-shaped text is redacted", `error: ${JSON.stringify(failed.error)}`);
    check(inOrder(got, ["snapshot.started", "snapshot.created", "fenced.task.started", "phase.failed", "fence.released", "operation.failed"]) && !got.includes("fenced.task.completed"), "the verified rollback point is kept, the failed fenced task is not marked complete, and the fence is released before the verdict", `events: ${got.join(", ")}`);
    await db.close();
}
// --- 5. a refused job start is logged under the holder's operation ------------
{
    const logDir = freshLogDir();
    const dir = freshDir();
    const stateTs = path.resolve(import.meta.dirname, "../src/maintenance/state.ts");
    const lock = acquireOperationLock({ operationId: "holder-op", kind: "backup", origin: "manual" }, dir);
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import { admitOrExit } from ${JSON.stringify(stateTs)}; admitOrExit("probe");`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", SCOPE_BACKUP_DIR: dir, SCOPE_LOG_DIR: logDir, SCOPE_LOG_STDOUT: "0" },
    });
    lock.release();
    const evs = events(logDir, "holder-op");
    check(r.status === 75 && evs.length === 1 && evs[0].event === "admission.refused" && evs[0].level === "WARN" && evs[0].metadata.refused === "job probe", "a manual job refused during maintenance appears in the holder's history", `status=${r.status} events=${JSON.stringify(evs)}`);
}
// --- 6. restore (on a throwaway database only) ----------------------------------
{
    const logDir = freshLogDir();
    const { file, db } = await freshDb();
    const dir = freshDir();
    const b = await createBackup({ dbPath: file, dir, origin: "manual", ...fast });
    const name = b.manifest!.name;
    await db.close();
    let refused: unknown = null;
    try {
        await restoreBackup({ dbPath: file, dir, name, acknowledgeDataLoss: false, ...fast });
    }
    catch (e) {
        refused = e;
    }
    check(refused instanceof RestoreRefusedError, "a restore without explicit data-loss acknowledgement is refused before the fence is taken", `refusal: ${String(refused)}`);
    const res = await restoreBackup({ dbPath: file, dir, name, acknowledgeDataLoss: true, ...fast });
    const evs = events(logDir, res.operation.id);
    const got = names(evs);
    check(res.ok && inOrder(got, ["drain.started", "quiescence.confirmed", "drain.completed", "snapshot.started", "snapshot.created", "integrity.checked", "artifact.published", "manifest.written", "fence.released", "operation.completed"]), "a PostgreSQL restore records drain, verified rescue dump, fence release and completion under one operation_id", `events: ${got.join(", ")}`);
    const rescueName = res.operation.rescueBackup!;
    check(listBackups(dir).some((x) => x.name === rescueName && x.valid) && evs.some((e) => e.event === "snapshot.started" && e.metadata.artifactOrigin === "rescue"), "the protected rescue dump named by the operation exists and is valid", `rescue: ${rescueName}`);
    const failing = await restoreBackup({ dbPath: file, dir, name, acknowledgeDataLoss: true, ...fast, deps: { failAt: "after-install" } });
    const fev = events(logDir, failing.operation.id);
    const fgot = names(fev);
    check(!failing.ok && inOrder(fgot, ["fence.released", "operation.failed"]) && !fgot.includes("operation.completed") && fev.find((e) => e.event === "operation.failed")!.error.message.includes("injected failure") && failing.operation.warnings.some((w) => w.includes("recovered from")), "a failed PostgreSQL restore uses the verified rescue dump, releases the fence and never reports completion", `events: ${fgot.join(", ")} warnings=${failing.operation.warnings.join("; ")}`);
}
for (const [k, v] of Object.entries(savedEnv))
    (v === undefined ? delete process.env[k] : (process.env[k] = v)); // leave the runner's isolation env as found
for (const resource of postgresDatabases) await resource.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
