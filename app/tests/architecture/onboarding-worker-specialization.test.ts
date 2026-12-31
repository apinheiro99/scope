import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_ROOT } from "../support/canonical-layout.ts";
import { projectWorkerClassCapacity } from "../../src/onboarding-worker-capacity.ts";

const pool = readFileSync(join(APP_ROOT, "src/onboarding-pool.ts"), "utf8");
const policy = readFileSync(join(APP_ROOT, "src/onboarding-worker-policy.ts"), "utf8");

test("onboarding pool has four explicit specialized handlers and a thin class dispatcher", () => {
  for (const name of ["runExecutionWorker", "runDiscoveryWorker", "runHeavyRetrievalWorker", "runDelayedRetryWorker"]) {
    assert.match(pool, new RegExp(`const ${name}: SpecializedWorkerHandler`), `${name} must be an explicit handler`);
  }
  assert.match(pool, /const specializedWorkers: Record<OnboardingWorkerClass, SpecializedWorkerHandler>/);
  assert.match(pool, /await specializedWorkers\[queueClassOf\(lane\)\]\(lane, workerId, nowIso\)/);
  const genericLoop = pool.slice(pool.indexOf("const worker = async"), pool.indexOf("// Task #773"));
  assert.doesNotMatch(genericLoop, /executePosting\(|advanceLane\(|const\s+(heavy|retry|posting)\s*=|if\s*\((heavy|retry|posting)\)/,
    "generic worker loop must coordinate only; class execution semantics belong to specialized handlers");
});

test("worker read model keeps posting-count aggregation bounded, never per provider", () => {
  const workers = readFileSync(join(APP_ROOT, "src/onboarding-pool-workers.ts"), "utf8");
  assert.match(workers, /GROUP BY provider/);
  assert.doesNotMatch(workers, /SELECT posting_id FROM retrieval_retries WHERE provider=\?/,
    "pending counts must not issue a posting lookup per provider");
});

test("empty classes consume/report zero workers and preserve their own free capacity", () => {
  const maxima = { execution: 2, discovery: 3, heavy: 1, retry: 2 } as const;
  const classes = projectWorkerClassCapacity(maxima, [], []);
  assert.deepEqual(classes.execution, { max: 2, active: 0, dispatching: 0, free: 2, overCapacity: 0 });
  assert.deepEqual(classes.discovery, { max: 3, active: 0, dispatching: 0, free: 3, overCapacity: 0 });
  assert.deepEqual(classes.heavy, { max: 1, active: 0, dispatching: 0, free: 1, overCapacity: 0 });
  assert.deepEqual(classes.retry, { max: 2, active: 0, dispatching: 0, free: 2, overCapacity: 0 });
});

test("a worker serves its class order and maintenance has one declared class owner", () => {
  assert.match(pool, /for \(const served of CLASS_SERVICE_ORDER\[workerClass\]\) pick \?\?= firstStartable\(served\)/);
  assert.match(pool, /queue\.find\(\(key\) => key\.startsWith\("maintenance:"\) && queueClassOf\(key\) === workerClass\)/);
  assert.match(pool, /queueClassOf\(key\) !== workerClass/);
  for (const [key, owner] of [
    ["maintenance:expired-recheck", "retry"],
    ["maintenance:revalidation", "retry"],
    ["maintenance:discovery", "discovery"],
    ["maintenance:reprobe", "discovery"],
    ["maintenance:strategy-health", "discovery"],
  ]) {
    assert.match(policy, new RegExp(`"${key}": "${owner}"`));
  }
});
