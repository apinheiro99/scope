import test from "node:test";
import assert from "node:assert/strict";
import { projectWorkerSlots, type WorkerSlotOverlay } from "../../src/onboarding-pool-workers.ts";

const maxima = { execution: 2, discovery: 5, heavy: 1, retry: 2 } as const;

const identities = (slots: ReturnType<typeof projectWorkerSlots>) =>
  Object.fromEntries(Object.entries(slots).map(([kind, rows]) => [kind, rows.map((r) => r.slot)]));

test("claim/dispatch churn changes slot state only, never row count/order/identity across all four classes", () => {
  const first = projectWorkerSlots(
    maxima,
    [
      { workerId: "pool-execution-w2", workerClass: "execution", slot: 2 },
      { workerId: "pool-discovery-w5", workerClass: "discovery", slot: 5 },
      { workerId: "pool-retry-w1", workerClass: "retry", slot: 1 },
    ],
    [
      { workerClass: "heavy", slot: 1, state: "starting", workerId: "pool-heavy-w1", claimId: "heavy:10" },
    ] satisfies WorkerSlotOverlay[],
  );
  const second = projectWorkerSlots(
    maxima,
    [{ workerId: "pool-discovery-w2", workerClass: "discovery", slot: 2 }],
    [
      { workerClass: "execution", slot: 1, state: "running", workerId: "pool-execution-w1", claimId: "posting:11" },
      { workerClass: "discovery", slot: 4, state: "starting", workerId: "pool-discovery-w4", claimId: "lane.example" },
      { workerClass: "retry", slot: 2, state: "running", workerId: "pool-retry-w2", claimId: "retry:12" },
    ] satisfies WorkerSlotOverlay[],
  );

  assert.deepEqual(identities(first), identities(second));
  assert.deepEqual(identities(first), {
    execution: [1, 2],
    discovery: [1, 2, 3, 4, 5],
    heavy: [1],
    retry: [1, 2],
  });
  assert.notDeepEqual(first, second, "states/content should be free to change while identities remain stable");
});

test("configured maximum is the only input that changes visible row count", () => {
  const before = projectWorkerSlots(maxima, []);
  const after = projectWorkerSlots({ ...maxima, discovery: 3 }, []);
  assert.deepEqual(before.execution.map((r) => r.slot), after.execution.map((r) => r.slot));
  assert.deepEqual(before.heavy.map((r) => r.slot), after.heavy.map((r) => r.slot));
  assert.deepEqual(before.retry.map((r) => r.slot), after.retry.map((r) => r.slot));
  assert.deepEqual(before.discovery.map((r) => r.slot), [1, 2, 3, 4, 5]);
  assert.deepEqual(after.discovery.map((r) => r.slot), [1, 2, 3]);
});
