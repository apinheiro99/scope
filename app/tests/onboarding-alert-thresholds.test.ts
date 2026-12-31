import { DbDriver } from "../src/db/driver.ts";
// tests/onboarding-alert-thresholds.test.ts — Taiga SCOPE Task #737 (Story #731): the alert thresholds of the Task #732 settings contract,
// served by the existing GET/PATCH /system/settings. Defaults, null = disabled, whole-block validation, atomic failure, read-back. Isolated DB only.
import fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, ROOT } from './helpers.mjs';
const envBefore = { ...process.env };
const sandbox = createSandbox('onboarding-alert-thresholds-');
const dbPath = join(sandbox, 'scope-test');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_TRACKER = join(sandbox, 'applications.md');
process.env.SCOPE_TRACKER_DB = dbPath;
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups');
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_LOG_STDOUT = '0';
const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { buildServer } = await imp('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await imp('src/observability-api/db.ts');
const store = await imp('lib/onboarding-observability-settings.ts');
const check = (ok: boolean, msg: string, detail?: unknown) => (ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`));
const rows = async () => JSON.stringify(await getDriver().query("SELECT key, value FROM runtime_settings WHERE key LIKE 'onboarding_observability.%' ORDER BY key"));
const patch = async (onboardingObservability: unknown) => app.inject({ method: 'PATCH', url: '/system/settings', payload: { onboardingObservability } as object });
const alerts = async () => (await app.inject({ method: 'GET', url: '/system/settings' })).json().data.onboardingObservability.alerts;
const has = async (key: string) => (await getDriver().query('SELECT 1 FROM runtime_settings WHERE key = ?', [key])).length > 0;
const K = store.ONBOARDING_OBSERVABILITY_KEYS;
resetDbForTests();
getDriver();
const app = buildServer();
try {
    console.log('\ndefaults');
    const a0 = await alerts();
    check(a0.executionStarvationMinutes === 10 && a0.coverageGapIntervals === 2 && a0.queueDepthWarning === null && a0.lowSlotUtilization === null && a0.successRatioWarning === null, 'GET returns the defaults: starvation 2 x 5 min, coverage gap 2 intervals, the other three disabled (null)', a0);
    check(await rows() === '[]', 'defaults store no rows');
    console.log('\nthe starvation default follows the interval until it is set explicitly');
    const p1 = await patch({ aggregationIntervalMinutes: 10 });
    check(p1.statusCode === 200 && p1.json().data.onboardingObservability.alerts.executionStarvationMinutes === 20 && !(await has(K.alertExecutionStarvationMinutes)), 'interval 10 -> effective starvation default 20, and no starvation row is pinned', p1.json());
    const p2 = await patch({ alerts: { executionStarvationMinutes: 30 } });
    check(p2.statusCode === 200 && (await has(K.alertExecutionStarvationMinutes)) && (await alerts()).executionStarvationMinutes === 30, 'an explicit starvation threshold is stored');
    const p3 = await patch({ aggregationIntervalMinutes: 20 });
    check(p3.statusCode === 200 && (await alerts()).executionStarvationMinutes === 30, 'an explicit threshold is not moved by a later interval edit');
    const before = await rows();
    const p4 = await patch({ aggregationIntervalMinutes: 40 });
    check(p4.statusCode === 400 && await rows() === before, 'an interval longer than the explicit starvation threshold is rejected whole (400, nothing written)', p4.json());
    console.log('\nnull disables a nullable threshold; omitted means unchanged');
    await patch({ aggregationIntervalMinutes: 5 });
    await patch({ alerts: { queueDepthWarning: 50, successRatioWarning: 90 } });
    check((await alerts()).queueDepthWarning === 50 && (await alerts()).successRatioWarning === 90, 'queue depth and success ratio set');
    await patch({ alerts: { queueDepthWarning: null } });
    check((await alerts()).queueDepthWarning === null && !(await has(K.alertQueueDepth)) && (await alerts()).successRatioWarning === 90, 'null disables queue depth (row removed, never a stored zero) and leaves success ratio untouched');
    await patch({ alerts: { coverageGapIntervals: 4 } });
    check((await alerts()).coverageGapIntervals === 4 && (await alerts()).successRatioWarning === 90, 'a single-field patch leaves the other thresholds unchanged');
    console.log('\nlow slot utilization is a pair: partial merge, null disables');
    await patch({ alerts: { lowSlotUtilization: { thresholdPercent: 30, durationMinutes: 15 } } });
    check(JSON.stringify((await alerts()).lowSlotUtilization) === JSON.stringify({ thresholdPercent: 30, durationMinutes: 15 }), 'both fields stored');
    await patch({ alerts: { lowSlotUtilization: { thresholdPercent: 40 } } });
    check(JSON.stringify((await alerts()).lowSlotUtilization) === JSON.stringify({ thresholdPercent: 40, durationMinutes: 15 }), 'a partial object merges over the current pair');
    await patch({ alerts: { lowSlotUtilization: null } });
    check((await alerts()).lowSlotUtilization === null && !(await has(K.alertLowSlotPercent)) && !(await has(K.alertLowSlotMinutes)), 'null disables both fields');
    const noPair = await patch({ alerts: { lowSlotUtilization: { thresholdPercent: 40 } } });
    check(noPair.statusCode === 400 && (await alerts()).lowSlotUtilization === null, 'enabling with only one of the two fields is rejected', noPair.json());
    console.log('\ninvalid values: 400 and nothing written');
    const snapshot = await rows();
    const invalid: [
        string,
        unknown
    ][] = [
        ['starvation 0', { alerts: { executionStarvationMinutes: 0 } }],
        ['starvation null (not nullable)', { alerts: { executionStarvationMinutes: null } }],
        ['starvation 2.5', { alerts: { executionStarvationMinutes: 2.5 } }],
        ['starvation below the interval', { alerts: { executionStarvationMinutes: 3 } }],
        ['starvation 1441', { alerts: { executionStarvationMinutes: 1441 } }],
        ['coverage gap 0', { alerts: { coverageGapIntervals: 0 } }],
        ['coverage gap 289', { alerts: { coverageGapIntervals: 289 } }],
        ['coverage gap null', { alerts: { coverageGapIntervals: null } }],
        ['queue 0', { alerts: { queueDepthWarning: 0 } }],
        ['queue -1', { alerts: { queueDepthWarning: -1 } }],
        ['queue string', { alerts: { queueDepthWarning: '5' } }],
        ['low slot percent 0', { alerts: { lowSlotUtilization: { thresholdPercent: 0, durationMinutes: 15 } } }],
        ['low slot percent 101', { alerts: { lowSlotUtilization: { thresholdPercent: 101, durationMinutes: 15 } } }],
        ['low slot duration below the interval', { alerts: { lowSlotUtilization: { thresholdPercent: 30, durationMinutes: 2 } } }],
        ['low slot not an object', { alerts: { lowSlotUtilization: 5 } }],
        ['success 0', { alerts: { successRatioWarning: 0 } }],
        ['success 101', { alerts: { successRatioWarning: 101 } }],
        ['alerts not an object', { alerts: 7 }],
        ['valid alert + invalid retention (no partial write)', { alerts: { queueDepthWarning: 99 }, retention: { detailedDays: 99 } }],
    ];
    for (const [name, body] of invalid) {
        const r = await patch(body);
        check(r.statusCode === 400 && await rows() === snapshot, `invalid PATCH (${name}) returns 400 and writes nothing`, { code: r.statusCode });
    }
    console.log('\nthe Task #738 card path (interval/retention only) leaves the alert thresholds alone');
    const keep = JSON.stringify(await alerts());
    await patch({ aggregationIntervalMinutes: 5, retention: { detailedDays: 10, hourlyDays: 20, laneProviderDays: 40 } });
    check(JSON.stringify(await alerts()) === keep, 'an interval/retention PATCH changes no alert threshold');
    console.log('\nread-back after a fresh DB handle and a restarted server');
    const fresh = new DbDriver(dbPath);
    const viaFresh = await store.readOnboardingObservabilitySettings(fresh);
    await fresh.close();
    check(JSON.stringify(viaFresh.alerts) === keep, 'a fresh DB handle reads the same effective alert block', viaFresh.alerts);
    await app.close();
    resetDbForTests();
    const app2 = buildServer();
    const re = (await app2.inject({ method: 'GET', url: '/system/settings' })).json().data.onboardingObservability.alerts;
    check(JSON.stringify(re) === keep, 'a restarted server returns it over GET /system/settings', re);
    await app2.close();
    console.log('\ncorrupt stored alert rows read as the defaults (never a fake number)');
    resetDbForTests();
    const conn = getDriver();
    await conn.exec("INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, 'banana', '2026-10-14T00:00:00.000Z') ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", [K.alertQueueDepth]);
    await conn.exec("INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, '0', '2026-10-14T00:00:00.000Z') ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", [K.alertCoverageGapIntervals]);
    const corrupt = await store.readOnboardingObservabilitySettings(conn);
    check(corrupt.alerts.queueDepthWarning === null && corrupt.alerts.coverageGapIntervals === 2 && corrupt.retention.detailedDays === 10, 'invalid alert rows fall back to the alert defaults and leave the interval/retention section intact', corrupt);
}
finally {
    resetDbForTests();
    for (const k of Object.keys(process.env))
        if (!(k in envBefore))
            delete process.env[k];
    Object.assign(process.env, envBefore);
    fs.rmSync(sandbox, { recursive: true, force: true });
}
