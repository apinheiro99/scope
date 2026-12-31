import test from "node:test";
import assert from "node:assert/strict";
import { createHermeticDb } from "./support/hermetic-db.ts";
import { DbDriver } from "../src/db/driver.ts";
import { projectWorkerClassCapacity, readWorkerCapacitySnapshot } from "../src/onboarding-worker-capacity.ts";
import { setOnboardingWorkerMaxima, workerClassForClaimKey } from "../src/onboarding-worker-policy.ts";

test("worker capacity snapshot classifies every claim under exactly one specialized cap", async () => {
  const h = await createHermeticDb(import.meta.url);
  const db = new DbDriver(h.path);
  const now = "2026-12-02T20:00:00.000Z";
  try {
    await setOnboardingWorkerMaxima(db, { execution: 2, discovery: 3, heavy: 1, retry: 2 }, now);
    for (const [key, worker] of [["posting:1","p-execution-w1"],["lane.example.org","p-discovery-w1"],["heavy:3","p-heavy-w1"],["retry:4","p-retry-w1"],["maintenance:revalidation","p-retry-w2"]] as const) {
      await db.query("INSERT INTO onboarding_lane_claims(provider,worker_id,claimed_at,expires_at) VALUES(?,?,?,?)", [key, worker, now, "2026-12-02T21:00:00.000Z"]);
    }
    const v = await readWorkerCapacitySnapshot(db, now);
    assert.deepEqual(v.classes.execution, { max: 2, active: 1, dispatching: 0, free: 1, overCapacity: 0 });
    assert.deepEqual(v.classes.discovery, { max: 3, active: 1, dispatching: 0, free: 2, overCapacity: 0 });
    assert.deepEqual(v.classes.heavy, { max: 1, active: 1, dispatching: 0, free: 0, overCapacity: 0 });
    assert.deepEqual(v.classes.retry, { max: 2, active: 2, dispatching: 0, free: 0, overCapacity: 0 });
    assert.deepEqual(v.claims.map((c) => [c.workerClass, c.slot]).sort(), [['discovery',1],['execution',1],['heavy',1],['retry',1],['retry',2]], 'claim identity exposes the canonical logical slot from worker id');
  } finally { await db.close(); await h.dispose(); }
});

test("a worker with an active claim is not double-counted as dispatching", () => {
  const maxima = { execution: 2, discovery: 3, heavy: 1, retry: 2 };
  const claims = [{ claimId: "posting:1", workerId: "p-execution-w1", workerClass: "execution" as const, slot: 1, claimedAt: "2026-12-02T20:00:00.000Z", expiresAt: "2026-12-02T21:00:00.000Z" }];
  const dispatches = [
    { workerId: "p-execution-w1", workerClass: "execution" as const, slot: 1 },
    { workerId: "p-execution-w2", workerClass: "execution" as const, slot: 2 },
  ];
  assert.deepEqual(projectWorkerClassCapacity(maxima, claims, dispatches).execution,
    { max: 2, active: 1, dispatching: 1, free: 0, overCapacity: 0 });
});

test("claim key has one canonical class owner", () => {
  assert.equal(workerClassForClaimKey("posting:10"), "execution");
  assert.equal(workerClassForClaimKey("retry:10"), "retry");
  assert.equal(workerClassForClaimKey("heavy:10"), "heavy");
  assert.equal(workerClassForClaimKey("maintenance:strategy-health"), "discovery");
  assert.equal(workerClassForClaimKey("acme.example"), "discovery");
});
