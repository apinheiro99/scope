// Story #880 / Task #881: the web side of the screen snapshot contract — single-flight, last-known-good, monotonic freshness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createScreenController, freshnessLabel, freshnessOf, type SnapshotEnvelope } from "../../../web/src/lib/screen-snapshot.ts";
import { LIVE_REFRESH_MS } from "../../../web/src/lib/live-refresh.ts";

const env = (n: number): SnapshotEnvelope<{ n: number }> => ({ screen: "x", generatedAt: "g", startedAt: "s", durationMs: 1, threshold: "normal", view: { n } });
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };

test("a tick that arrives while the request is running sends nothing and queues nothing", async () => {
  let calls = 0;
  const gate = deferred<{ state: "ok"; data: SnapshotEnvelope<{ n: number }> }>();
  const c = createScreenController({ screen: "x", mono: () => 0, fetchSnapshot: () => { calls++; return gate.promise; } });
  const first = c.tick();
  assert.equal(await c.tick(), false);
  assert.equal(await c.tick(), false);
  assert.equal(calls, 1);
  gate.resolve({ state: "ok", data: env(1) });
  await first;
  assert.equal(calls, 1, "no replay after the pending request finished");
  assert.equal(c.getState().snapshot?.view.n, 1);
});

test("a failed refresh keeps the last valid snapshot and reports degradation separately", async () => {
  let ok = true;
  const c = createScreenController({ screen: "x", mono: () => 5, fetchSnapshot: async () => (ok ? { state: "ok" as const, data: env(7) } : { state: "unreachable" as const, reason: "timed out after 8s" }) });
  await c.tick();
  ok = false;
  await c.tick();
  const s = c.getState();
  assert.equal(s.snapshot?.view.n, 7);
  assert.match(s.error ?? "", /timed out/);
  assert.equal(s.receivedAtMono, 5, "freshness keeps counting from the last VALID snapshot");
  ok = true;
  await c.tick();
  assert.equal(c.getState().error, null);
});

test("a failure before any snapshot is an error state, not a fake snapshot", async () => {
  const c = createScreenController({ screen: "x", mono: () => 0, fetchSnapshot: async () => ({ state: "error" as const, reason: "HTTP 500" }) });
  await c.tick();
  assert.deepEqual([c.getState().snapshot, c.getState().error, c.getState().loading], [null, "HTTP 500", false]);
});

test("a reload during a running request runs exactly once more, and a changed param reloads", async () => {
  const seen: unknown[] = [];
  const gate = deferred<{ state: "ok"; data: SnapshotEnvelope<{ n: number }> }>();
  let first = true;
  const c = createScreenController({ screen: "x", mono: () => 0, fetchSnapshot: (_s, p) => { seen.push(p); if (first) { first = false; return gate.promise; } return Promise.resolve({ state: "ok" as const, data: env(2) }); } });
  const t = c.tick();
  await c.reload();
  await c.reload();
  gate.resolve({ state: "ok", data: env(1) });
  await t;
  assert.equal(seen.length, 2, "one request running + one follow-up, however many reloads were asked");
  await c.setParams({ view: "expired" });
  assert.deepEqual(seen.at(-1), { view: "expired" });
  const before = seen.length;
  await c.setParams({ view: "expired" });
  assert.equal(seen.length, before, "the same params do not reload");
});

test("Issue #914: a rejected first fetch ends loading with an error and no snapshot", async () => {
  const c = createScreenController({ screen: "x", mono: () => 0, fetchSnapshot: () => Promise.reject(new Error("socket hang up")) });
  await c.tick();
  const s = c.getState();
  assert.equal(s.snapshot, null);
  assert.equal(s.loading, false);
  assert.match(s.error ?? "", /socket hang up/);
});

test("Issue #914: a rejected refresh keeps the previous valid snapshot and sets the error", async () => {
  let reject = false;
  const c = createScreenController({ screen: "x", mono: () => 3, fetchSnapshot: () => (reject ? Promise.reject(new Error("boom")) : Promise.resolve({ state: "ok" as const, data: env(9) })) });
  await c.tick();
  reject = true;
  await c.tick();
  const s = c.getState();
  assert.equal(s.snapshot?.view.n, 9);
  assert.match(s.error ?? "", /boom/);
  assert.equal(s.receivedAtMono, 3);
});

test("Issue #914: a rejection with a queued reload drains one follow-up", async () => {
  let calls = 0;
  let rejectFirst!: (e: Error) => void;
  const first = new Promise<never>((_, rej) => { rejectFirst = rej; });
  const c = createScreenController({ screen: "x", mono: () => 0, fetchSnapshot: () => { calls++; return calls === 1 ? first : Promise.resolve({ state: "ok" as const, data: env(4) }); } });
  const t = c.tick();
  await c.reload();
  await c.reload();
  rejectFirst(new Error("down"));
  await t;
  assert.equal(calls, 2, "one rejected request + exactly one follow-up");
  assert.equal(c.getState().snapshot?.view.n, 4);
  assert.equal(c.getState().error, null);
});

test("Issue #914: a response started with old params never replaces state after the params advanced", async () => {
  const gates: Array<ReturnType<typeof deferred<{ state: "ok"; data: SnapshotEnvelope<{ n: number }> }>>> = [];
  const c = createScreenController({ screen: "x", mono: () => 0, params: { v: "A" }, fetchSnapshot: () => { const g = deferred<{ state: "ok"; data: SnapshotEnvelope<{ n: number }> }>(); gates.push(g); return g.promise; } });
  const t = c.tick();
  await c.setParams({ v: "B" });
  gates[0].resolve({ state: "ok", data: env(1) });
  await Promise.resolve();
  assert.equal(c.getState().snapshot, null, "the obsolete A response is not applied while B is pending");
  gates[1].resolve({ state: "ok", data: env(2) });
  await t;
  assert.equal(c.getState().snapshot?.view.n, 2);
});

test("Issue #914: A to B to C during one in-flight request produces one follow-up using C", async () => {
  const seen: unknown[] = [];
  const gate = deferred<{ state: "ok"; data: SnapshotEnvelope<{ n: number }> }>();
  const c = createScreenController({ screen: "x", mono: () => 0, params: { v: "A" }, fetchSnapshot: (_s, p) => { seen.push(p); return seen.length === 1 ? gate.promise : Promise.resolve({ state: "ok" as const, data: env(3) }); } });
  const t = c.tick();
  await c.setParams({ v: "B" });
  await c.setParams({ v: "C" });
  gate.resolve({ state: "ok", data: env(1) });
  await t;
  assert.deepEqual(seen, [{ v: "A" }, { v: "C" }]);
  assert.equal(c.getState().snapshot?.view.n, 3);
});

test("freshness is fresh through one cadence, delayed after one, stale after two, and reads as relative time", () => {
  assert.equal(LIVE_REFRESH_MS, 15_000);
  assert.equal(freshnessOf(15_000, LIVE_REFRESH_MS), "fresh");
  assert.equal(freshnessOf(15_001, LIVE_REFRESH_MS), "delayed");
  assert.equal(freshnessOf(30_000, LIVE_REFRESH_MS), "delayed");
  assert.equal(freshnessOf(30_001, LIVE_REFRESH_MS), "stale");
  assert.equal(freshnessLabel(7_400), "Updated 7s ago");
  assert.equal(freshnessLabel(125_000), "Updated 2m 5s ago");
});
