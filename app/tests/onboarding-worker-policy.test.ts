import test from "node:test";
import assert from "node:assert/strict";
import { DbDriver } from "../src/db/driver.ts";
import { ensureSpecializedWorkerPoolsSchema } from "../src/onboarding-worker-pools-migration.ts";
import { DEFAULT_WORKER_MAX, readOnboardingWorkerMaxima, setOnboardingWorkerMaxima, WORKER_MAX_SETTING_KEY } from "../src/onboarding-worker-policy.ts";

test("specialized worker maxima are canonical, independently configurable, and retire shared-pool settings", async () => {
  const db = new DbDriver(":memory:");
  try {
    await db.query("INSERT INTO runtime_settings(key,value,updated_at) VALUES('onboarding_pool_size','6',?),('onboarding_queue_priority_execution','100',?) ON CONFLICT(key) DO NOTHING", [new Date().toISOString(), new Date().toISOString()]);
    await ensureSpecializedWorkerPoolsSchema(db, "2026-12-02T20:00:00.000Z");
    assert.deepEqual(await readOnboardingWorkerMaxima(db), DEFAULT_WORKER_MAX);
    const old = await db.query("SELECT key FROM runtime_settings WHERE key IN ('onboarding_pool_size','onboarding_queue_priority_execution')");
    assert.equal(old.length, 0);

    const changed = await setOnboardingWorkerMaxima(db, { execution: 4, heavy: 6 }, "2026-12-02T20:01:00.000Z");
    assert.equal(changed.kind, "ok");
    if (changed.kind === "ok") assert.deepEqual(changed.maxima, { execution: 4, discovery: 2, heavy: 6, retry: 1 });
    const rows = await db.query<{ key: string; value: string }>("SELECT key,value FROM runtime_settings WHERE key IN (?,?,?,?) ORDER BY key", Object.values(WORKER_MAX_SETTING_KEY));
    assert.equal(rows.length, 4);

    const invalid = await setOnboardingWorkerMaxima(db, { retry: 0 }, "2026-12-02T20:02:00.000Z");
    assert.equal(invalid.kind, "invalid");
    assert.equal((await readOnboardingWorkerMaxima(db)).retry, 1);
  } finally { await db.close(); }
});
