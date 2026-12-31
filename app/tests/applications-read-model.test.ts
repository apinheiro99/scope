import { DbDriver } from "../src/db/driver.ts";
// tests/applications-read-model.test.ts — Taiga SCOPE Task #839 (Story #836, Issue #834): PostgreSQL test database `applications` is the
// only operational source of application facts. The read model (lib/read/applications.ts) and GET /applications serve it,
// scan dedup consumes it, and editing the generated data/applications.md changes nothing. Temp DB and temp dirs only.
import fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, ROOT } from './helpers.mjs';
const sandbox = createSandbox('applications-read-model-');
const ENV_KEYS = ['SCOPE_DB', 'SCOPE_TRACKER', 'SCOPE_TRACKER_DB', 'SCOPE_LOG_DIR', 'SCOPE_LOG_STDOUT'] as const;
const envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const dbPath = join(sandbox, 'scope-test');
const trackerPath = join(sandbox, 'applications.md');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_TRACKER = trackerPath;
process.env.SCOPE_TRACKER_DB = dbPath;
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_LOG_STDOUT = '0';
const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);

const { listApplicationsAsync, getApplicationAsync, listKnownApplicationsAsync } = await imp('src/lib/read/applications.ts');
const { buildServer } = await imp('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await imp('src/observability-api/db.ts');
const { collectSeenUrls, collectSeenCompanyRoles } = await imp('src/scan/legacy-scan.ts');
const { seedTrackerDb } = await imp('tests/support/tracker-fixture.ts');
const check = (ok: boolean, msg: string, detail?: unknown) => ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
const FIXTURE = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 2 | 2026-07-02 | Beta | Designer | 4.0/5 | Applied | ✅ | [2](../reports/002-beta-2026-07-02.md) | https://beta.example.com/jobs/2 |
| 1 | 2026-07-01 | Acme | Engineer | 4.2/5 | Evaluated | ❌ | [1](../reports/001-acme-2026-07-01.md) | first |
`;
fs.writeFileSync(trackerPath, FIXTURE);
seedTrackerDb({ tracker: trackerPath, db: dbPath });
const db = new DbDriver(dbPath);
try {
    // read model
    const items = await listApplicationsAsync(db);
    check(items.length === 2 && items[0].n === '2' && items[1].n === '1', 'listApplications returns every application in tracker order', items.map((i: any) => i.n));
    check(items[0].company === 'Beta' && items[0].status === 'Applied' && items[0].score === '4.0/5' && items[0].pdf === '✅'
        && items[0].report === '[2](../reports/002-beta-2026-07-02.md)' && items[0].via === '', 'an application carries the facts the web renders', items[0]);
    check((await getApplicationAsync(db, 1))?.company === 'Acme' && (await getApplicationAsync(db, 99)) === null, 'getApplication finds one by tracker number and null otherwise');
    const known = await listKnownApplicationsAsync(db);
    const beta = known.find((k: any) => k.company === 'Beta');
    check(beta?.urls.includes('https://beta.example.com/jobs/2') && known.find((k: any) => k.company === 'Acme')?.urls.length === 0, 'listKnownApplications exposes company, role and every URL an application is known by', known);
    // scan dedup consumes the read model, not the file
    const seen = collectSeenUrls({ applications: known }, {}).seen;
    check(seen.has('https://beta.example.com/jobs/2'), 'scan URL dedup is seeded from the applications read model', [...seen]);
    const roles = collectSeenCompanyRoles({ applications: known }, {});
    check([...roles].some((k: string) => k.startsWith('acme::engineer')) && [...roles].some((k: string) => k.startsWith('beta::designer')), 'scan company+role dedup is seeded from the applications read model', [...roles]);
}
finally {
    await db.close();
}
// GET /applications
resetDbForTests();
getDriver();
const app = buildServer();
try {
    const res = await app.inject({ method: 'GET', url: '/applications' });
    const body = res.json();
    check(res.statusCode === 200 && body.status === 'ok' && body.data.total === 2 && body.data.items[0].company === 'Beta', 'GET /applications serves the applications from the database', body);
    // the generated file is not an input: a hand edit changes nothing
    fs.writeFileSync(trackerPath, FIXTURE.replace('Beta', 'Edited').concat('| 3 | 2026-07-03 | Ghost | Role | 3.0/5 | Applied | ❌ | — | edited by hand |\n'));
    const after = (await app.inject({ method: 'GET', url: '/applications' })).json();
    check(after.data.total === 2 && after.data.items.some((i: any) => i.company === 'Beta') && !after.data.items.some((i: any) => i.company === 'Ghost'), 'editing applications.md does not change what GET /applications serves', after);
    // an empty table is "no_data", not a fake empty list
    const empty = createSandbox('applications-read-model-empty-');
    const emptyDb = new DbDriver(join(empty, 'scope-test'));
    try {
        check((await listApplicationsAsync(emptyDb)).length === 0, 'an empty database yields no applications');
    }
    finally {
        await emptyDb.close();
    }
}
finally {
    await app.close();
    for (const k of ENV_KEYS) {
        if (envBefore[k] === undefined)
            delete process.env[k];
        else
            process.env[k] = envBefore[k];
    }
}
