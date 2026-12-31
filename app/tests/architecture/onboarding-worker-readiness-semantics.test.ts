import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_ROOT } from "../support/canonical-layout.ts";
import { isWorkerRunnable, type ReadinessSnapshot } from "../../src/onboarding-readiness.ts";

const NOW = "2026-12-03T12:00:00.000Z";
const screenSrc = readFileSync(join(APP_ROOT, "src/observability-api/screens/index.ts"), "utf8");
const FUTURE = "2026-12-03T13:00:00.000Z";
const snap = (eligible: string[]): ReadinessSnapshot => ({
  eligible: new Set(eligible),
  catalog: [] as never,
  waits: new Map(),
  gates: new Map(),
});

test("worker readiness is lane eligibility plus effective next-at, not pipeline stage", () => {
  const ready = snap(["lane.example"]);
  assert.equal(isWorkerRunnable(ready, "lane.example", null, NOW), true);
  assert.equal(isWorkerRunnable(ready, "lane.example", NOW, NOW), true);
  assert.equal(isWorkerRunnable(ready, "lane.example", FUTURE, NOW), false);
  assert.equal(isWorkerRunnable(snap([]), "lane.example", null, NOW), false);
});

test("queue consumes the readiness owner, exposes in-flight explicitly, and does not re-gate by stage", () => {
  const src = readFileSync(join(APP_ROOT, "src/onboarding-queues.ts"), "utf8");
  assert.match(src, /isWorkerRunnable\(readiness, lane, nextEligibleAt, nowIso\)/);
  assert.doesNotMatch(src, /isRunnable\(cand/);
  assert.doesNotMatch(src, /stage === "V5".*continue/);
  assert.match(src, /const inFlight = claimed\.has\(claimKey\)/);
  assert.match(src, /const status = it\.inFlight \? "running"/);
});

test("screen diagnostics prefer observed active/dispatching work over an already-claimed runnable count of zero", () => {
  const active = screenSrc.indexOf('cap.active > 0 ? "running"');
  const dispatching = screenSrc.indexOf('cap.dispatching > 0 ? "dispatching"');
  const empty = screenSrc.indexOf('queue.runnable === 0 ? "no_runnable_work"');
  assert.ok(active >= 0 && dispatching > active && empty > dispatching,
    "running/dispatching must win before no_runnable_work when claims have removed work from runnable count");
});

test("screen diagnostics use supervisor heartbeat liveness between periodic passes", () => {
  assert.match(screenSrc, /readSupervisorStatus\(db, nowIso/);
  assert.match(screenSrc, /!supervisor\.alive \? "supervisor_not_running"/);
  assert.doesNotMatch(screenSrc, /moduleState\?\.operational !== "running" \? "supervisor_not_running"/);
  assert.match(screenSrc, /: "waiting_next_pass";/);
});

test("Heavy and Delayed Retry builders cannot bypass the canonical eligible-lane snapshot", () => {
  const src = readFileSync(join(APP_ROOT, "src/onboarding-pool.ts"), "utf8");
  assert.match(src, /buildHeavyItems = async \(nowIso: string, eligibleLanes: ReadonlySet<string>\)/);
  assert.match(src, /filter\(\(r\) => eligibleLanes\.has\(r\.lane\)/);
  assert.match(src, /buildRetryItems = async \(nowIso: string, eligibleLanes: ReadonlySet<string>\)/);
  assert.match(src, /if \(!eligibleLanes\.has\(lane\)/);
});
