// Story #880 / Task #881: behavior of the site's one clock — a subscriber still running is never called again (skipped, not
// queued), and an unsubscribed (inactive) screen is never called. Driven with mocked timers; no sleeping.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as unknown as Record<string, unknown>;
g.window = { addEventListener() {}, removeEventListener() {} };
g.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
const { subscribeLive, LIVE_REFRESH_MS } = await import("../../../web/src/lib/live-refresh.ts");

test("a pending run plus later cadence ticks sends nothing more and queues nothing; the next tick after it finished runs again", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    let calls = 0;
    let release!: () => void;
    const unsubscribe = subscribeLive(() => { calls++; return new Promise<void>((r) => { release = r; }); });
    mock.timers.tick(LIVE_REFRESH_MS);
    assert.equal(calls, 1);
    mock.timers.tick(LIVE_REFRESH_MS * 3);
    assert.equal(calls, 1, "ticks while the request is running are skipped");
    release();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(calls, 1, "no replay of the skipped ticks");
    mock.timers.tick(LIVE_REFRESH_MS);
    assert.equal(calls, 2);
    unsubscribe();
  } finally {
    mock.timers.reset();
  }
});

test("an unsubscribed screen is never called again and the clock stops", () => {
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    let calls = 0;
    const unsubscribe = subscribeLive(() => { calls++; });
    mock.timers.tick(LIVE_REFRESH_MS);
    assert.equal(calls, 1);
    unsubscribe();
    mock.timers.tick(LIVE_REFRESH_MS * 4);
    assert.equal(calls, 1);
  } finally {
    mock.timers.reset();
  }
});
