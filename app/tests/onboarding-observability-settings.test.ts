import { DbDriver } from "../src/db/driver.ts";
import { pgStmt } from "./support/pg-test-sql.ts";
// tests/onboarding-observability-settings.test.ts — Taiga SCOPE Task #732 (Story #731): the typed onboardingObservability settings
// contract in runtime_settings, exposed through the existing GET/PATCH /system/settings. Isolated DB only.
import fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, ROOT } from './helpers.mjs';
const envBefore = { ...process.env };
const sandbox = createSandbox('onboarding-observability-settings-');
const dbPath = join(sandbox, 'scope-test.db');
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
const rows = () => pgStmt(getDriver(), "SELECT key, value FROM runtime_settings WHERE key LIKE 'onboarding_observability.%' ORDER BY key").all();
const rowCount = async () => (await rows()).length;
const patch = async (payload: unknown) => app.inject({ method: 'PATCH', url: '/system/settings', payload: payload as object });
const get = async () => (await app.inject({ method: 'GET', url: '/system/settings' })).json();
resetDbForTests();
getDriver();
const app = buildServer();
try {
    // 1-2. Defaults come from the typed contract, with no rows stored.
    const d0 = (await get()).data;
    check((await rowCount()) === 0, 'a fresh DB stores no onboarding_observability rows (no migration needed)', await rows());
    {
        const { alerts, ...base } = d0.onboardingObservability;
        check(JSON.stringify(base) === JSON.stringify({ aggregationIntervalMinutes: 5, retention: { detailedDays: 30, hourlyDays: 60, laneProviderDays: 90 } }) && alerts !== undefined, 'GET /system/settings returns data.onboardingObservability with the defaults (interval + retention; alerts are covered by the alert thresholds suite)', d0.onboardingObservability);
    }
    check(d0.timezone === undefined && d0.label === undefined && d0.logging && typeof d0.logging.retentionDays === 'number', 'the logging policy is still returned and there is no timezone/label field (Task #879)', Object.keys(d0));
    // 3. Partial patch: omitted means unchanged, response is the full effective block.
    const p1 = await patch({ onboardingObservability: { aggregationIntervalMinutes: 15 } });
    check(p1.statusCode === 200 && p1.json().data.onboardingObservability.aggregationIntervalMinutes === 15 && p1.json().data.onboardingObservability.retention.hourlyDays === 60, 'partial PATCH changes only the sent field and returns the full block', p1.json());
    check(p1.json().data.timezone === undefined, 'an onboardingObservability-only PATCH answers without any timezone', p1.json().data.timezone);
    const p2 = await patch({ onboardingObservability: { retention: { detailedDays: 10, hourlyDays: 20 } } });
    const b2 = p2.json().data.onboardingObservability;
    check(p2.statusCode === 200 && b2.aggregationIntervalMinutes === 15 && b2.retention.detailedDays === 10 && b2.retention.hourlyDays === 20 && b2.retention.laneProviderDays === 90, 'partial retention PATCH keeps the other tiers and the interval', b2);
    // 4. Invalid patches: 400 and NOTHING written (whole-block validation, atomic).
    const snapshot = JSON.stringify(await rows());
    const invalid: [
        string,
        unknown
    ][] = [
        ['interval 0', { aggregationIntervalMinutes: 0 }],
        ['interval 61', { aggregationIntervalMinutes: 61 }],
        ['interval 2.5', { aggregationIntervalMinutes: 2.5 }],
        ['interval string', { aggregationIntervalMinutes: '5' }],
        ['interval null', { aggregationIntervalMinutes: null }],
        ['detailed above hourly', { retention: { detailedDays: 25 } }],
        ['lane below hourly', { retention: { laneProviderDays: 15 } }],
        ['retention 366', { retention: { laneProviderDays: 366 } }],
        ['retention 0', { retention: { detailedDays: 0 } }],
        ['valid interval + invalid retention (no partial write)', { aggregationIntervalMinutes: 30, retention: { detailedDays: 99 } }],
        ['retention not an object', { retention: 5 }],
    ];
    for (const [name, body] of invalid) {
        const r = await patch({ onboardingObservability: body });
        check(r.statusCode === 400 && JSON.stringify(await rows()) === snapshot, `invalid PATCH (${name}) returns 400 and writes nothing`, { code: r.statusCode });
    }
    const notObj = await patch({ onboardingObservability: 'x' });
    check(notObj.statusCode === 400 && JSON.stringify(await rows()) === snapshot, 'a non-object onboardingObservability returns 400 and writes nothing', notObj.statusCode);
    const empty = await patch({});
    check(empty.statusCode === 400, 'an empty PATCH keeps the existing 400', empty.statusCode);
    // 5. There is no timezone to write any more (Task #879): a timezone-only PATCH has nothing to do, a combined one writes only the block.
    const tzOnly = await patch({ timezone: 'Asia/Tokyo' });
    check(tzOnly.statusCode === 400, 'a timezone-only PATCH is refused: onboardingObservability is the only writable setting', tzOnly.statusCode);
    const both = await patch({ timezone: 'Europe/Lisbon', onboardingObservability: { aggregationIntervalMinutes: 1 } });
    check(both.statusCode === 200 && both.json().data.timezone === undefined && both.json().data.onboardingObservability.aggregationIntervalMinutes === 1 && (await getDriver().query("SELECT 1 FROM runtime_settings WHERE key = 'system_timezone'")).length === 0, 'a PATCH carrying a timezone writes the block, ignores the timezone and stores no system_timezone row', both.json().data);
    // 6. Read-back through a fresh DB handle and a fresh server (reload proof), isolated DB.
    const fresh = new DbDriver(dbPath);
    const viaFresh = await store.readOnboardingObservabilitySettings(fresh);
    await fresh.close();
    check(viaFresh.aggregationIntervalMinutes === 1 && viaFresh.retention.detailedDays === 10 && viaFresh.retention.hourlyDays === 20 && viaFresh.retention.laneProviderDays === 90, 'a fresh DB handle reads back the persisted block', viaFresh);
    await app.close();
    resetDbForTests();
    const app2 = buildServer();
    const reread = (await app2.inject({ method: 'GET', url: '/system/settings' })).json().data.onboardingObservability;
    check(reread.aggregationIntervalMinutes === 1 && reread.retention.detailedDays === 10, 'a restarted server returns the persisted block over GET', reread);
    await app2.close();
    // 7. Typed contract used directly (what #737/#738 import): defaults, atomic failure, corrupt rows.
    resetDbForTests();
    const conn = getDriver();
    const shared = await store.readOnboardingObservabilitySettings(conn);
    check(shared.retention.hourlyDays === 20, 'the shared reader returns the stored effective block', shared);
    let threw = false;
    const before = JSON.stringify(await rows());
    try {
        await store.setOnboardingObservabilitySettingsAsync(conn, { aggregationIntervalMinutes: 5, retention: { detailedDays: 50, hourlyDays: 20, laneProviderDays: 90 }, alerts: store.ONBOARDING_OBSERVABILITY_DEFAULTS.alerts });
    }
    catch {
        threw = true;
    }
    check(threw && JSON.stringify(await rows()) === before, 'the shared writer throws on an invalid block and writes nothing', await rows());
    // Failure mid-write rolls the whole PostgreSQL transaction back.
    const realTransaction = conn.transaction.bind(conn);
    let calls = 0;
    (conn as any).transaction = async (fn: (tx: DbDriver) => Promise<unknown>) => realTransaction(async (tx: DbDriver) => {
        const wrapped = Object.create(tx) as DbDriver;
        wrapped.exec = async (sql: string, params: any[] = []) => {
            if (/INSERT INTO runtime_settings/.test(sql) && ++calls === 3) throw new Error('injected');
            return tx.exec(sql, params);
        };
        return fn(wrapped);
    });
    threw = false;
    try {
        await store.setOnboardingObservabilitySettingsAsync(conn, { aggregationIntervalMinutes: 7, retention: { detailedDays: 11, hourlyDays: 22, laneProviderDays: 33 }, alerts: { ...store.ONBOARDING_OBSERVABILITY_DEFAULTS.alerts, executionStarvationMinutes: 14 } });
    }
    catch {
        threw = true;
    }
    (conn as any).transaction = realTransaction;
    check(threw && JSON.stringify(await rows()) === before, 'a failure on the third row rolls back the whole block (all-or-nothing)', await rows());
    await pgStmt(conn, "UPDATE runtime_settings SET value = 'banana' WHERE key = ?").run(store.ONBOARDING_OBSERVABILITY_KEYS.aggregationIntervalMinutes);
    const corrupt = await store.readOnboardingObservabilitySettings(conn);
    check(JSON.stringify({ ...corrupt, alerts: undefined }) === JSON.stringify({ aggregationIntervalMinutes: 5, retention: { detailedDays: 10, hourlyDays: 20, laneProviderDays: 90 }, alerts: undefined }), 'a corrupt stored value reads as that key default, never a fake number', corrupt);
    await pgStmt(conn, "UPDATE runtime_settings SET value = '95' WHERE key = ?").run(store.ONBOARDING_OBSERVABILITY_KEYS.detailedDays);
    const inconsistent = await store.readOnboardingObservabilitySettings(conn);
    check(JSON.stringify({ ...inconsistent, alerts: undefined }) === JSON.stringify({ ...store.ONBOARDING_OBSERVABILITY_DEFAULTS, alerts: undefined }), 'an inconsistent stored block reads as the defaults, not a half-valid mix', inconsistent);
}
finally {
    resetDbForTests();
    for (const k of Object.keys(process.env))
        if (!(k in envBefore))
            delete process.env[k];
    Object.assign(process.env, envBefore);
    fs.rmSync(sandbox, { recursive: true, force: true });
}
