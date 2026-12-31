// Run: node --test tests/web/lib/operations-overview.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOperationsOverview, flowState, groupFailures, type OverviewInput, type WorkerModule } from "../../../src/lib/operational/operations-overview.ts";
import { buildHealthIssues, buildMonitoredSystems } from "../../../src/lib/operational/health-issues.ts";
import type { SchedulerEntry, SchedulersData } from "../../../src/lib/operational/dashboard-status.ts";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const DAY = 24 * 60;
const JOBS = ["gmail-intake", "scan", "rank", "discovery"] as const;

function job(name: SchedulerEntry["name"], startedMinutesAgo: number, failureClass: "auth_invalid_grant" | null = null): SchedulerEntry {
  const at = ago(startedMinutesAgo);
  return {
    name,
    configured: { enabled: true, mode: "interval", pollIntervalMinutes: 60, activeWindowStart: "00:00", activeWindowEnd: "23:59" },
    occurrence: {
      evaluatedAt: ago(0), evidenceState: "ok",
      latest: {
        scheduledFor: at, expectedBy: null, status: failureClass ? "failed" : "completed", startedAt: at, finishedAt: at, durationMs: 1, runId: null,
        exitCode: failureClass ? 1 : 0, errorMessage: failureClass ? "invalid_grant" : null, failureClass, logRef: null, updatedAt: at,
      },
    },
  };
}

const worker = (moduleKey: string, code?: string): WorkerModule => ({ moduleKey, desired: "on", operational: code ? "error" : "idle", attention: code ? [{ code, detail: "" }] : [] });

function input(entries: SchedulerEntry[], over: Partial<OverviewInput> = {}): OverviewInput {
  const schedulers = { state: "ok" as const, data: { schedulers: entries } satisfies SchedulersData };
  return {
    scopeState: "running", modules: JOBS.map((k) => worker(k)), issues: buildHealthIssues(schedulers), systems: buildMonitoredSystems(schedulers, null),
    lastSuccess: {}, failedRuns: [], flow: [{ id: "collected", done: 5, lastAt: ago(1), waiting: null, failed: 0 }], machine: { load5: 1, cpus: 8 }, ...over,
  };
}

test("everything working asks for nothing", () => {
  const o = buildOperationsOverview(input(JOBS.map((n) => job(n, 5))));
  assert.equal(o.tone, "ok");
  assert.deepEqual(o.actions, []);
});

test("the December incident: all workers down and the Gmail token expired give exactly the two actions", () => {
  const entries = [job("gmail-intake", 21 * DAY, "auth_invalid_grant"), job("scan", 21 * DAY), job("rank", 21 * DAY), job("discovery", 21 * DAY)];
  const o = buildOperationsOverview(input(entries, { modules: JOBS.map((k) => worker(k, "heartbeat_stale")) }));
  assert.equal(o.tone, "error");
  assert.match(o.sentence, /not coming in/);
  assert.deepEqual(o.actions.map((a) => a.id), ["workers-down", "email-intake"], "the late jobs are a consequence and add no noise");
  assert.equal(o.actions[0].title, "No worker is running");
  assert.equal(o.actions[0].action.href, "/observability#workers");
  assert.equal(o.actions[1].action.intent, "renew-email-access");
  assert.ok(o.workers.every((w) => w.process === "down" && w.lastSuccessAt === null));
});

test("one stopped worker is named; a deliberately stopped SCOPE is not reported as a crash", () => {
  const fresh = JOBS.map((n) => job(n, 5));
  const one = buildOperationsOverview(input(fresh, { modules: [worker("scan", "heartbeat_stale"), worker("rank")] }));
  assert.match(one.actions[0].title, /1 worker not running: ATS Source Scan/);
  const stopped = buildOperationsOverview(input(fresh, { scopeState: "stopped", modules: JOBS.map((k) => ({ ...worker(k), desired: "off", operational: "stopped" })) }));
  assert.deepEqual([stopped.tone, stopped.actions.map((a) => a.id)], ["attention", ["scope-stopped"]]);
});

test("a stage is stuck only when work waits and nothing finished", () => {
  const s = (done: number, waiting: number | null) => flowState({ id: "ranked", done, waiting, lastAt: null, failed: 0 });
  assert.deepEqual([s(0, 118), s(3, 118), s(0, 0), s(0, null)], ["stuck", "moving", "quiet", "quiet"]);
  const o = buildOperationsOverview(input(JOBS.map((n) => job(n, 5)), { flow: [{ id: "ranked", done: 0, waiting: 118, lastAt: ago(DAY * 21), failed: 0 }] }));
  assert.deepEqual(o.actions.map((a) => [a.id, a.action.href]), [["stuck-ranked", "/observability/health?issue=rank"]]);
});

test("machine load is shown only when it is high enough to make runs time out", () => {
  const at = (load5: number) => buildOperationsOverview(input(JOBS.map((n) => job(n, 5)), { machine: { load5, cpus: 8 } })).actions.map((a) => a.id);
  assert.deepEqual([at(16), at(85)], [[], ["machine-overloaded"]]);
});

test("no reported worker is unknown, never healthy", () => {
  assert.equal(buildOperationsOverview(input([], { modules: [] })).tone, "unknown");
});

test("failures group by job and cause, ignore ids and paths, and say whether a success followed", () => {
  const run = (jobKey: string, minutes: number, errorMessage: string) => ({ jobKey, failedAt: ago(minutes), failureClass: "local_dependency", errorMessage });
  const groups = groupFailures(
    [
      run("gmail-intake", 5, "pipeline lock timeout: /data/a.lock pid 12"), run("gmail-intake", 30, "pipeline lock timeout: /data/b.lock pid 99"),
      run("gmail-intake", 40, "Connection terminated"), run("scan", 60, "Connection terminated"),
    ],
    { scan: ago(10) },
  );
  assert.deepEqual(groups.map((g) => [g.jobLabel, g.count, g.recovered]), [["Email intake", 2, false], ["Email intake", 1, false], ["ATS Source Scan", 1, true]]);
});
