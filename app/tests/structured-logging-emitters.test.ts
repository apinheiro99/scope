// tests/structured-logging-emitters.test.ts — Taiga SCOPE Story #316 (Issue #315): the emitters that were not on the
// canonical structured logging contract after Story #309 now are. Everything runs on temp databases and temp log
// directories (SCOPE_LOG_DIR); the real logs/ and PostgreSQL test database are never touched, and no scheduler job is enabled.
//
// 1. The four scheduler loops write canonical lifecycle lines (service, job_id, event, status) and mirror them to
//    stdout, driven through the real scheduler processes with every job disabled.
// 2. A real child run (rank) writes run.started / run.output / run.finished task lines with a duration, and does NOT
//    mirror them (the child's output is already captured in the file).
// 3. The Gmail per-message decision trail is canonical daily JSONL (component gmail-intake-audit), redacted, pruned.
// 4. The Observability API logger turns app.log.error(err) into a canonical, redacted line, never throws on a bad log
//    directory, and the API's retention pass prunes its own and the maintenance log files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import { systemToday } from '../src/system-time.ts';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-structured-logging-test-"));
const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
const SYNTHETIC_TOKEN = "synthetic-not-a-real-secret-2222222222";
type Ev = Record<string, any>;
const readJsonl = (file: string): Ev[] => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const dayFiles = (dir: string, component: string): string[] => fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => new RegExp(`^${component}-\\d{4}-\\d{2}-\\d{2}\\.jsonl$`).test(n)).sort().map((n) => path.join(dir, n)) : [];
const eventsOf = (dir: string, component: string): Ev[] => dayFiles(dir, component).flatMap(readJsonl);
// One migrated temp database shared by the subprocess/child-run checks. Every scheduler job is disabled in it.
const dbPath = path.join(tmp, "scope-test");
{
    const db = new DbDriver(dbPath);
    await db.exec("UPDATE runtime_modules SET desired = 'off'");
    await db.close();
}
const savedEnv = { SCOPE_DB: process.env.SCOPE_DB, SCOPE_LOG_DIR: process.env.SCOPE_LOG_DIR, SCOPE_LOG_STDOUT: process.env.SCOPE_LOG_STDOUT };
// Back to the runner's isolation directory (never unset: with call-time resolution an unset value would be the real logs/).
const resetLogDir = () => {
    if (savedEnv.SCOPE_LOG_DIR === undefined)
        delete process.env.SCOPE_LOG_DIR;
    else
        process.env.SCOPE_LOG_DIR = savedEnv.SCOPE_LOG_DIR;
};
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_LOG_STDOUT = "0"; // in-process checks; the subprocess checks set it explicitly
// ---------------------------------------------------------------------------
// 1. Scheduler loops: canonical lifecycle lines + stdout mirror, via the real processes.
// ---------------------------------------------------------------------------
const JOBS = [
    { key: "gmail-intake", file: "src/gmail-intake-scheduler.ts", component: "gmail-intake-scheduler", unit: "scope-gmail-intake.service" },
    { key: "scan", file: "src/scan-scheduler.ts", component: "scan-scheduler", unit: "scope-scan.service" },
    { key: "rank", file: "src/rank-scheduler.ts", component: "rank-scheduler", unit: "scope-rank.service" },
    { key: "discovery", file: "src/discovery-scheduler.ts", component: "discovery-scheduler", unit: "scope-discovery.service" },
];
async function runLoopUntilStarted(job: (typeof JOBS)[number], logDir: string): Promise<{
    stdout: string;
    exitCode: number | null;
}> {
    const child = spawn(process.execPath, [job.file], {
        cwd: APP,
        env: { ...process.env, SCOPE_LOG_DIR: logDir, SCOPE_LOG_STDOUT: "1", SCOPE_DB: dbPath },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && !eventsOf(logDir, job.component).some((e) => e.event === "scheduler.started"))
        await new Promise((r) => setTimeout(r, 200));
    await new Promise((r) => setTimeout(r, 1500)); // the loop installs its SIGTERM handler right after the boot line
    child.kill("SIGTERM");
    const exitCode: number | null = await new Promise((resolve) => child.on("close", (code) => resolve(code)));
    return { stdout, exitCode };
}
for (const job of JOBS) {
    const logDir = path.join(tmp, `logs-${job.key}`);
    const { stdout } = await runLoopUntilStarted(job, logDir);
    const evs = eventsOf(logDir, job.component);
    const started = evs.find((e) => e.event === "scheduler.started");
    const stopped = evs.find((e) => e.event === "scheduler.stopped");
    check(!!started && started.service === job.unit && started.job_id === job.key && started.status === "started" && started.component === job.component && !!started.runId && started.level === "INFO", `${job.key}: scheduler.started line is canonical (service ${job.unit}, job_id ${job.key}, status started)`, `${job.key}: scheduler.started line missing or malformed: ${JSON.stringify(started)}`);
    check(!!stopped && stopped.status === "completed" && stopped.service === job.unit, `${job.key}: scheduler.stopped line written on SIGTERM`, `${job.key}: scheduler.stopped missing: ${JSON.stringify(stopped)}`);
    const mirrored = stdout.split("\n").filter(Boolean).map((l) => { try {
        return JSON.parse(l);
    }
    catch {
        return null;
    } }).filter(Boolean) as Ev[];
    check(mirrored.some((e) => e.event === "scheduler.started" && e.component === job.component), `${job.key}: lifecycle lines are mirrored to stdout as the same JSONL`, `${job.key}: stdout mirror missing, stdout=${stdout.slice(0, 200)}`);
}
// ---------------------------------------------------------------------------
// 2. A real child run (rank, empty temp database): task lines, duration, no mirror.
// ---------------------------------------------------------------------------
{
    const logDir = path.join(tmp, "logs-rank-task");
    // Ranking refuses to run without a profile file: give the child an empty one.
    const previousProfile = process.env.SCOPE_PROFILE;
    process.env.SCOPE_PROFILE = path.join(tmp, "profile.yml");
    fs.writeFileSync(process.env.SCOPE_PROFILE, "{}\n");
    // It also needs an active resume: the child imports cv.md from the private directory.
    const privateDir = process.env.SCOPE_PRIVATE_DIR;
    process.env.SCOPE_PRIVATE_DIR = tmp;
    fs.writeFileSync(path.join(tmp, "cv.md"), "# Test Person\n\n## Skills\n\nTypeScript\n");
    process.env.SCOPE_LOG_DIR = logDir;
    const mirrored: string[] = [];
    const origLog = console.log;
    let exitCode: number;
    try {
        const rank = await import("../src/rank-scheduler.ts");
        const { DEFAULT_POLICY } = await import("../src/logger.ts");
        console.log = (...a: unknown[]) => void mirrored.push(a.join(" "));
        exitCode = await rank.runRankOnce({ ...DEFAULT_POLICY }, "rank-test-run");
    }
    finally {
        console.log = origLog; // restore before any assertion prints
        if (privateDir === undefined) delete process.env.SCOPE_PRIVATE_DIR;
        else process.env.SCOPE_PRIVATE_DIR = privateDir;
        resetLogDir();
        if (previousProfile === undefined) delete process.env.SCOPE_PROFILE;
        else process.env.SCOPE_PROFILE = previousProfile;
    }
    {
        const evs = eventsOf(logDir, "rank-task");
        const events = evs.map((e) => e.event);
        const fin = evs.find((e) => e.event === "run.finished");
        check(exitCode === 0, "rank child run exits 0 on the empty temp database", `rank child run exited ${exitCode}`);
        check(events[0] === "run.started" && events.includes("run.output") && events.at(-1) === "run.finished" && evs.every((e) => e.service === "scope-rank.service" && e.job_id === "rank" && e.runId === "rank-test-run"), "rank task lines carry run.started / run.output / run.finished with service, job_id and the run id", `rank task lines wrong: ${JSON.stringify(events)}`);
        check(!!fin && fin.status === "completed" && typeof fin.duration_ms === "number", "run.finished has status completed and a duration_ms", `run.finished malformed: ${JSON.stringify(fin)}`);
        check(mirrored.length === 0, "task lines are not mirrored to stdout (the child output is already in the file)", `task lines were mirrored: ${mirrored.join(" | ").slice(0, 200)}`);
    }
}
// ---------------------------------------------------------------------------
// 3. Gmail decision trail.
// ---------------------------------------------------------------------------
{
    const { appendLog } = await import("../src/gmail-intake.ts");
    const eil = await import("../lib/email-intake-logger.ts");
    const auditDir = path.join(tmp, "audit");
    process.env.SCOPE_LOG_DIR = auditDir; // the canonical resolver decides where the trail goes; point it at this check's directory
    appendLog({ ts: "2026-10-11T12:00:00.000Z", id: "msg-1", decision: "imported", subject: `Bearer ${SYNTHETIC_TOKEN}`, company: "Acme" }, "email-intake-run-1");
    appendLog({ ts: "2026-10-11T12:00:01.000Z", id: "msg-2", decision: "error", reason: "boom" }, "email-intake-run-1");
    const files = dayFiles(auditDir, eil.AUDIT_COMPONENT);
    const evs = files.flatMap(readJsonl);
    check(files.length === 1 && fs.readdirSync(auditDir).every((n) => n.endsWith(".jsonl")), "audit trail is one daily JSONL file (component gmail-intake-audit) and nothing but JSONL is written", `audit files=${files.length} dir=${fs.readdirSync(auditDir)}`);
    check(evs.length === 2 && evs.every((e) => e.component === "gmail-intake-audit" && e.service === "scope-gmail-intake" && e.event === "message.decision" && e.runId === "email-intake-run-1") && evs[0].metadata.id === "msg-1" && evs[0].metadata.company === "Acme" && evs[0].ts === "2026-10-11T12:00:00.000Z", "audit lines are canonical: event message.decision, run id, entry fields under metadata, original ts kept", `audit lines wrong: ${JSON.stringify(evs)}`);
    check(evs[1].level === "ERROR" && evs[0].level === "INFO", "a decision of 'error' is logged at ERROR, others at INFO", `levels wrong: ${evs.map((e) => e.level)}`);
    check(!JSON.stringify(evs).includes(SYNTHETIC_TOKEN), "a credential-shaped value inside an audit entry is redacted before disk", "audit trail leaked a synthetic token");
    const old = path.join(auditDir, `${eil.AUDIT_COMPONENT}-2020-01-01.jsonl`);
    fs.writeFileSync(old, "{}\n");
    const pruned = eil.pruneAuditLogs(new Date(), 7);
    check(pruned.deleted.length === 1 && !fs.existsSync(old) && dayFiles(auditDir, eil.AUDIT_COMPONENT).length === 1, "audit retention pass deletes only the expired day file", `prune result ${JSON.stringify(pruned)}`);
}
// ---------------------------------------------------------------------------
// 4. Observability API logger + retention.
// ---------------------------------------------------------------------------
{
    const api = await import("../src/observability-api/logging.ts");
    const logDir = path.join(tmp, "logs-api");
    process.env.SCOPE_LOG_DIR = logDir;
    api.apiLogger.error(new Error(`route failed with Bearer ${SYNTHETIC_TOKEN}`));
    api.apiLogger.warn({ route: "/ranking", attempt: 2 }, "slow query");
    api.apiLogger.info("hello");
    api.apiLogger.child({ reqId: "x" }).error({ err: new Error("child path") }, "child message");
    api.logApiEvent("backup.scheduler.error", "ERROR", "scheduled backup failed", { status: "failed", error: new Error("disk full") });
    const evs = eventsOf(logDir, "observability-api");
    const err = evs.find((e) => e.event === "api.error" && String(e.message).startsWith("route failed"));
    check(!!err && err.component === "observability-api" && err.service === "scope-observability-api" && err.level === "ERROR" && err.status === "failed" && err.error?.name === "Error" && !!err.runId, "app.log.error(err) becomes a canonical ERROR line (component, service, event api.error, status failed, error)", `api error line wrong: ${JSON.stringify(err)}`);
    check(!JSON.stringify(evs).includes(SYNTHETIC_TOKEN), "a bearer token inside an API error is redacted before disk", "API log leaked a synthetic token");
    const warn = evs.find((e) => e.level === "WARN");
    check(!!warn && warn.message === "slow query" && warn.metadata.route === "/ranking", "pino-shaped (obj, msg) call keeps the object as metadata and the message", `warn line wrong: ${JSON.stringify(warn)}`);
    check(evs.some((e) => e.message === "child message" && e.error?.message === "child path"), "child() returns a working logger and {err} is lifted into the error field", `child logger line missing: ${JSON.stringify(evs.map((e) => e.message))}`);
    check(evs.some((e) => e.event === "backup.scheduler.error" && e.status === "failed" && e.error?.message === "disk full"), "logApiEvent writes the backup-scheduler failure with its error", "backup.scheduler.error line missing");
    check(new Set(evs.map((e) => e.runId)).size === 1, "every line of one API process shares one run id", `run ids: ${[...new Set(evs.map((e) => e.runId))]}`);
    // Best-effort: a log directory that is really a file must not throw.
    const blocker = path.join(tmp, "not-a-dir");
    fs.writeFileSync(blocker, "x");
    process.env.SCOPE_LOG_DIR = path.join(blocker, "logs");
    const origErr = console.error;
    console.error = () => { };
    let threw = false;
    try {
        api.apiLogger.error(new Error("unwritable"));
        api.logApiEvent("api.started", "INFO", "x");
    }
    catch {
        threw = true;
    }
    finally {
        console.error = origErr;
    }
    check(!threw, "an unusable log directory never throws out of the API logger", "API logger threw on an unusable directory");
    // Retention pass: prunes the API's own and the maintenance log files, keeps recent ones.
    const pruneDir = path.join(tmp, "logs-prune");
    fs.mkdirSync(pruneDir, { recursive: true });
    process.env.SCOPE_LOG_DIR = pruneDir;
    const today = systemToday(); // log day files are named by the operational (ET) day
    for (const f of ["observability-api-2020-01-01", "maintenance-2020-01-01", `observability-api-${today}`, `maintenance-${today}`, "unrelated-2020-01-01"])
        fs.writeFileSync(path.join(pruneDir, `${f}.jsonl`), "{}\n");
    await api.refreshLoggingPolicyAndPrune(dbPath);
    const left = fs.readdirSync(pruneDir).sort();
    check(JSON.stringify(left) === JSON.stringify([`maintenance-${today}.jsonl`, `observability-api-${today}.jsonl`, "unrelated-2020-01-01.jsonl"]), "API retention pass deletes expired observability-api and maintenance day files, keeps today's and other components'", `retention left: ${left}`);
    resetLogDir();
}
// A real route error through the real Fastify server: logged once, canonically, and no per-request line appears.
{
    const routeLogDir = path.join(tmp, "logs-api-route");
    process.env.SCOPE_LOG_DIR = routeLogDir;
    const { buildServer } = await import("../src/observability-api/server.ts");
    const { getDriver, closeDb } = await import("../src/observability-api/db.ts");
    await getDriver().exec("ALTER TABLE sources RENAME TO sources_unreadable");
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/sources" });
    await app.close();
    await closeDb();
    const evs = eventsOf(routeLogDir, "observability-api");
    check(res.statusCode === 200 && evs.length === 1 && evs[0].event === "api.error" && /does not exist/.test(evs[0].message) && evs[0].component === "observability-api", "a failing route logs exactly one canonical api.error line through app.log.error (no per-request lines)", `route error logging wrong: status=${res.statusCode} lines=${JSON.stringify(evs.map((e) => [e.event, e.message]))}`);
}
for (const [k, v] of Object.entries(savedEnv))
    (v === undefined ? delete process.env[k] : (process.env[k] = v)); // leave the runner's isolation env as found
fs.rmSync(tmp, { recursive: true, force: true });
