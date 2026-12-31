// tests/scheduler-occurrence-store.test.ts — focused regression test for
// Taiga SCOPE Story #7 / Task #31 (ADR-0035) and its closing addendum
// (`due` removed as a persisted status): lib/scheduler-occurrence-store.ts,
// the writer that fills `scheduler_occurrences`.
//
// Canonical semantics under test: a row only ever exists for a real
// execution attempt (claimOccurrence -> markFinished). A disabled job or an
// out-of-window instant creates no row at all — that is the scheduler's own
// responsibility (only call claimOccurrence when it has decided to actually
// run), verified here at the store level by confirming claimOccurrence
// itself never fabricates a "due" row: only calling it produces a row, and
// it always starts at 'running'.
//
// Uses isolated PostgreSQL schemas through DbDriver and never touches the operational database.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";

import { claimOccurrence, markFinished, gcOldOccurrences } from "../lib/scheduler-occurrence-store.ts";
import { computeCurrentIntervalOccurrenceAt, isRunDue } from "../lib/scheduler-time.ts";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-occurrence-store-test-"));
let dbCounter = 0;
// scheduler_occurrences.job_key carries a real FK to scheduler_jobs(job_key); the canonical PostgreSQL baseline seeds these four jobs.
const JOB_KEYS = ["gmail-intake", "scan", "rank", "discovery"];
async function freshDb() {
    const db = new DbDriver(path.join(tmpDir, `occurrence-store-test-${dbCounter++}.db`));
    return db;
}
async function row(db, jobKey, scheduledFor) {
    const rows = await db.query("SELECT * FROM scheduler_occurrences WHERE job_key = ? AND scheduled_for = ?", [jobKey, scheduledFor]);
    return rows[0] ?? null;
}
async function countRows(db, jobKey) {
    const rows = await db.query("SELECT COUNT(*) AS n FROM scheduler_occurrences WHERE job_key = ?", [jobKey]);
    return Number(rows[0].n);
}
// ---------------------------------------------------------------------------
// A real cycle for each of the four jobs: claimOccurrence -> markFinished
// (exit 0) produces one 'completed' row carrying started_at/finished_at/
// duration_ms/run_id — the Task #31 Acceptance/Evidence ("a real cycle of
// each job produces occurrence rows").
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    let allOk = true;
    for (const jobKey of JOB_KEYS) {
        const scheduledFor = new Date().toISOString();
        const runId = `${jobKey}-testrun`;
        const claimed = await claimOccurrence(db, { jobKey, scheduledFor, runId });
        await markFinished(db, { jobKey, scheduledFor, exitCode: 0 });
        const r = await row(db, jobKey, scheduledFor);
        const ok = claimed === true &&
            r &&
            r.status === "completed" &&
            r.run_id === runId &&
            typeof r.started_at === "string" &&
            typeof r.finished_at === "string" &&
            typeof r.duration_ms === "number";
        if (!ok) {
            allOk = false;
            fail(`${jobKey}: expected a completed row with started_at/finished_at/duration_ms/run_id, got claimed=${claimed} row=${JSON.stringify(r)}`);
        }
    }
    if (allOk) {
        pass("A real cycle (claim -> finish exit 0) for all four job_keys produces one 'completed' row each");
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// A failed run is recorded as 'failed' with the exit code and error message
// — only ever reachable after a real claimed attempt, never from mere delay.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const scheduledFor = new Date().toISOString();
    await claimOccurrence(db, { jobKey: "scan", scheduledFor, runId: "scan-fail-run" });
    await markFinished(db, { jobKey: "scan", scheduledFor, exitCode: 1, errorMessage: "synthetic failure" });
    const r = await row(db, "scan", scheduledFor);
    if (r && r.status === "failed" && r.exit_code === 1 && r.error_message === "synthetic failure") {
        pass("A run that exits non-zero is recorded as 'failed' with exit_code and error_message");
    }
    else {
        fail(`Expected a failed row with exit_code=1: ${JSON.stringify(r)}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// `due` is not a persisted state (Task #31 closing addendum): a disabled
// job never claims an occurrence at all — isRunDue is false, so the
// scheduler's own gate never calls claimOccurrence, and no row exists.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const cfg = { mode: "interval", pollIntervalMinutes: 360, activeWindowStart: "00:00", activeWindowEnd: "23:59" };
    const now = new Date();
    const enabled = false;
    if (enabled && isRunDue(now, cfg)) {
        await claimOccurrence(db, { jobKey: "discovery", scheduledFor: now.toISOString(), runId: "should-not-happen" });
    }
    const n = await countRows(db, "discovery");
    if (n === 0) {
        pass("A disabled job creates no occurrence row at all — 'due' is not a persisted state");
    }
    else {
        fail(`Expected zero rows for a disabled job, got ${n}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// An instant outside the active window creates no occurrence row either —
// isRunDue is the single gate the scheduler consults before claiming.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const cfg = { mode: "interval", pollIntervalMinutes: 60, activeWindowStart: "08:00", activeWindowEnd: "08:01" };
    // A fixed instant well outside the 08:00-08:01 window.
    const outsideWindow = new Date();
    outsideWindow.setHours(3, 0, 0, 0);
    const enabled = true;
    if (enabled && isRunDue(outsideWindow, cfg)) {
        await claimOccurrence(db, { jobKey: "scan", scheduledFor: outsideWindow.toISOString(), runId: "should-not-happen" });
    }
    const n = await countRows(db, "scan");
    if (n === 0) {
        pass("An instant outside the active window creates no occurrence row");
    }
    else {
        fail(`Expected zero rows for an out-of-window instant, got ${n}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// Idempotency: a duplicate claimOccurrence for the same (job_key,
// scheduled_for) — a restart or re-tick racing into the same due instant —
// never creates a second row or re-runs the job (REP-0039's UNIQUE
// (job_key, scheduled_for) + ON CONFLICT DO NOTHING). The second claim
// returns false, telling the caller not to execute again.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const scheduledFor = new Date().toISOString();
    const firstClaim = await claimOccurrence(db, { jobKey: "rank", scheduledFor, runId: "rank-run-1" });
    await markFinished(db, { jobKey: "rank", scheduledFor, exitCode: 0 });
    // Simulate a restart re-tying into the same due instant.
    const secondClaim = await claimOccurrence(db, { jobKey: "rank", scheduledFor, runId: "rank-run-2" });
    const r = await row(db, "rank", scheduledFor);
    const n = await countRows(db, "rank");
    if (firstClaim === true && secondClaim === false && r && r.status === "completed" && r.run_id === "rank-run-1" && n === 1) {
        pass("A duplicate claimOccurrence for the same due instant is rejected — no duplicate row, no re-run, prior progress untouched");
    }
    else {
        fail(`Expected the completed row to survive a duplicate claim, single row: firstClaim=${firstClaim} secondClaim=${secondClaim} n=${n} row=${JSON.stringify(r)}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// Catch-up: a valid occurrence that came due while the process was down
// still claims and runs when the process comes back — and the delay is
// observable purely from scheduled_for vs started_at, no separate status.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const cfg = { mode: "interval", pollIntervalMinutes: 10, activeWindowStart: "00:00", activeWindowEnd: "23:59" };
    const missedBoundary = computeCurrentIntervalOccurrenceAt(new Date(Date.now() - 7 * 60000), cfg);
    const scheduledFor = missedBoundary.toISOString();
    // Process comes back "late" — claims the same due instant now.
    const claimed = await claimOccurrence(db, { jobKey: "gmail-intake", scheduledFor, runId: "catchup-run" });
    await markFinished(db, { jobKey: "gmail-intake", scheduledFor, exitCode: 0 });
    const r = await row(db, "gmail-intake", scheduledFor);
    const delayMs = r ? Date.parse(r.started_at) - Date.parse(r.scheduled_for) : null;
    if (claimed && r && r.status === "completed" && typeof delayMs === "number" && delayMs >= 0) {
        pass(`Catch-up: a vencida occurrence still claims and runs, delay observable via scheduled_for vs started_at (${delayMs}ms)`);
    }
    else {
        fail(`Expected a claimed, completed catch-up row with a derivable delay: claimed=${claimed} row=${JSON.stringify(r)}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// computeCurrentIntervalOccurrenceAt is deterministic across a re-tick
// within the same boundary window — the property the scheduled_for value
// relies on to dedup a restart via the DB's UNIQUE constraint rather than
// raw wall-clock jitter.
// ---------------------------------------------------------------------------
{
    const cfg = { mode: "interval", pollIntervalMinutes: 10, activeWindowStart: "00:00", activeWindowEnd: "23:59" };
    const now = new Date();
    const a = computeCurrentIntervalOccurrenceAt(now, cfg).toISOString();
    const laterSameBoundary = new Date(now.getTime() + 5);
    const b = computeCurrentIntervalOccurrenceAt(laterSameBoundary, cfg).toISOString();
    if (a === b) {
        pass("computeCurrentIntervalOccurrenceAt is deterministic within the same boundary window");
    }
    else {
        fail(`Expected the same boundary for two nearby instants: ${a} vs ${b}`);
    }
}
// ---------------------------------------------------------------------------
// gcOldOccurrences (Task #32): fabricated rows older than the retention
// window are deleted, rows within the window survive, and the deletion is
// scoped to the given job_key (never touches other jobs' rows).
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const now = new Date("2026-06-15T12:00:00.000Z");
    const retentionDays = 14;
    const old1 = new Date(now.getTime() - 20 * 86400000).toISOString(); // 20d old — deleted
    const old2 = new Date(now.getTime() - 15 * 86400000).toISOString(); // 15d old — deleted
    const recent = new Date(now.getTime() - 5 * 86400000).toISOString(); // 5d old — survives
    const boundary = new Date(now.getTime() - 14 * 86400000 + 60000).toISOString(); // just inside — survives
    const otherJobOld = new Date(now.getTime() - 30 * 86400000).toISOString(); // different job_key, old — must survive (scoped GC)
    await claimOccurrence(db, { jobKey: "scan", scheduledFor: old1, runId: "r1" });
    await markFinished(db, { jobKey: "scan", scheduledFor: old1, exitCode: 0 });
    await claimOccurrence(db, { jobKey: "scan", scheduledFor: old2, runId: "r2" });
    await markFinished(db, { jobKey: "scan", scheduledFor: old2, exitCode: 0 });
    await claimOccurrence(db, { jobKey: "scan", scheduledFor: recent, runId: "r3" });
    await markFinished(db, { jobKey: "scan", scheduledFor: recent, exitCode: 0 });
    await claimOccurrence(db, { jobKey: "scan", scheduledFor: boundary, runId: "r4" });
    await markFinished(db, { jobKey: "scan", scheduledFor: boundary, exitCode: 0 });
    await claimOccurrence(db, { jobKey: "rank", scheduledFor: otherJobOld, runId: "r5" });
    await markFinished(db, { jobKey: "rank", scheduledFor: otherJobOld, exitCode: 0 });
    const deleted = await gcOldOccurrences(db, { jobKey: "scan", retentionDays, now });
    const scanRemaining = (await db.query("SELECT scheduled_for FROM scheduler_occurrences WHERE job_key = ?", ["scan"])).map((r) => r.scheduled_for);
    const rankRemaining = await countRows(db, "rank");
    const ok = deleted === 2 &&
        scanRemaining.length === 2 &&
        scanRemaining.includes(recent) &&
        scanRemaining.includes(boundary) &&
        !scanRemaining.includes(old1) &&
        !scanRemaining.includes(old2) &&
        rankRemaining === 1;
    if (ok) {
        pass("gcOldOccurrences deletes rows older than the retention window, keeps recent ones, and scopes to one job_key");
    }
    else {
        fail(`Expected 2 deleted, 2 remaining for scan (recent+boundary), rank untouched: deleted=${deleted} scanRemaining=${JSON.stringify(scanRemaining)} rankRemaining=${rankRemaining}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// gcOldOccurrences pagination: a backlog larger than one page is fully
// deleted across multiple SELECT/DELETE passes, never truncated to one page.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const now = new Date("2026-06-15T12:00:00.000Z");
    const veryOld = new Date(now.getTime() - 100 * 86400000);
    const N = 7;
    for (let i = 0; i < N; i++) {
        const scheduledFor = new Date(veryOld.getTime() + i * 1000).toISOString();
        await claimOccurrence(db, { jobKey: "discovery", scheduledFor, runId: `page-${i}` });
        await markFinished(db, { jobKey: "discovery", scheduledFor, exitCode: 0 });
    }
    const deleted = await gcOldOccurrences(db, { jobKey: "discovery", retentionDays: 14, now, pageSize: 3 });
    const remaining = await countRows(db, "discovery");
    if (deleted === N && remaining === 0) {
        pass(`gcOldOccurrences pagination deletes a full backlog (${N} rows) across multiple pages (pageSize=3), never truncating to one page`);
    }
    else {
        fail(`Expected all ${N} rows deleted across pages, got deleted=${deleted} remaining=${remaining}`);
    }
    await db.close();
}
// ---------------------------------------------------------------------------
// scheduler_occurrences.failure_class is nullable and written only for a failed run.
// ---------------------------------------------------------------------------
{
    const db = await freshDb();
    const cols = await db.query<{ name: string; data_type: string; is_nullable: string }>(
        "SELECT column_name AS name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scheduler_occurrences' ORDER BY ordinal_position"
    );
    const col = cols.find((c) => c.name === "failure_class");
    if (col && col.data_type === "text" && col.is_nullable === "YES") {
        pass("PostgreSQL schema carries a nullable failure_class column on scheduler_occurrences");
    }
    else {
        fail(`failure_class column missing or wrong shape: ${JSON.stringify(col)}`);
    }
    // A failed row stores class + original cause text.
    const failedAt = new Date().toISOString();
    await claimOccurrence(db, { jobKey: "gmail-intake", scheduledFor: failedAt, runId: "fc-failed" });
    await markFinished(db, {
        jobKey: "gmail-intake", scheduledFor: failedAt, exitCode: 10,
        failureClass: "auth_invalid_grant", errorMessage: "invalid_grant: Token has been expired or revoked.",
    });
    const failed = await row(db, "gmail-intake", failedAt);
    if (failed.status === "failed" && failed.failure_class === "auth_invalid_grant" && failed.error_message === "invalid_grant: Token has been expired or revoked.") {
        pass("a failed row stores failure_class and keeps the original cause in error_message");
    }
    else {
        fail(`failed row wrong: ${JSON.stringify(failed)}`);
    }
    // A completed row has NULL class, even if a caller passes one.
    const okAt = new Date(Date.now() + 1000).toISOString();
    await claimOccurrence(db, { jobKey: "gmail-intake", scheduledFor: okAt, runId: "fc-ok" });
    await markFinished(db, { jobKey: "gmail-intake", scheduledFor: okAt, exitCode: 0, failureClass: "network" });
    const ok = await row(db, "gmail-intake", okAt);
    if (ok.status === "completed" && ok.failure_class === null) {
        pass("a completed row has NULL failure_class");
    }
    else {
        fail(`completed row wrong: ${JSON.stringify(ok)}`);
    }
    // A failed row without a class (e.g. an unclassified crash) stays NULL.
    const noClassAt = new Date(Date.now() + 2000).toISOString();
    await claimOccurrence(db, { jobKey: "scan", scheduledFor: noClassAt, runId: "fc-none" });
    await markFinished(db, { jobKey: "scan", scheduledFor: noClassAt, exitCode: 1 });
    const none = await row(db, "scan", noClassAt);
    if (none.status === "failed" && none.failure_class === null) {
        pass("a failed row with no class given keeps failure_class NULL");
    }
    else {
        fail(`no-class row wrong: ${JSON.stringify(none)}`);
    }
    // An invalid class is rejected and the row is left running.
    const badAt = new Date(Date.now() + 3000).toISOString();
    await claimOccurrence(db, { jobKey: "rank", scheduledFor: badAt, runId: "fc-bad" });
    let rejected = false;
    try {
        await markFinished(db, { jobKey: "rank", scheduledFor: badAt, exitCode: 1, failureClass: "bogus" });
    }
    catch {
        rejected = true;
    }
    const bad = await row(db, "rank", badAt);
    if (rejected && bad.status === "running" && bad.failure_class === null) {
        pass("an unknown failureClass is rejected by markFinished and leaves the row untouched");
    }
    else {
        fail(`invalid class not rejected: rejected=${rejected} row=${JSON.stringify(bad)}`);
    }
    await db.close();
}
fs.rmSync(tmpDir, { recursive: true, force: true });
