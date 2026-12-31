import { DbDriver } from "../src/db/driver.ts";
import { pgStmt } from "./support/pg-test-sql.ts";
// tests/pipeline-registry.test.ts — Taiga Story #189 / Task #207.
// Naming-consistency checks for the pipeline registry (src/lib/pipeline-registry.ts):
// the approved architecture is intact, every arrow defines its contract, the
// generated contract doc has not drifted, and every layer that spells a job key
// (DB seeds, systemd setup scripts, scheduler files, npm scripts) agrees with
// the registry. Layers that need a running API or the web package are in the
// second half of this file. Isolated temp DB; never touches PostgreSQL test database.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';
import { existsSync, readFileSync } from 'fs';
const sandbox = createSandbox('pipeline-registry-test-');
const dbPath = join(sandbox, 'scope-test.db');
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = dbPath;
const reg = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'pipeline-registry.ts')).href);
const { renderContractDoc, DOC_PATH } = await import(pathToFileURL(join(ROOT, 'scripts', 'gen-pipeline-contract-doc.ts')).href);
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const check = (ok: boolean, okMsg: string, failMsg: string): void => (ok ? pass(okMsg) : fail(failMsg));
try {
    // 1. The approved component names are immutable (Epic #186). Spelled here on purpose: renaming one must fail this test.
    const APPROVED = ['Email Intake', 'ATS Source Scan', 'Unified Intake Queue', 'Opportunity Extraction', 'Posting Enrichment', 'Canonical Postings', 'Opportunity Ranking', 'ATS Source Discovery'];
    const names = reg.STAGES.map((s) => s.name);
    check(JSON.stringify([...names].sort()) === JSON.stringify([...APPROVED].sort()), 'registry stages are exactly the 8 approved component names', `stage names changed: ${names.join(' | ')}`);
    const ids = new Set(reg.STAGES.map((s) => s.id));
    check(ids.size === reg.STAGES.length, 'stage ids are unique', 'duplicate stage id');
    // 2. Every arrow connects known stages and defines all seven facets.
    const arrowIds = new Set(reg.ARROWS.map((a) => a.id));
    check(arrowIds.size === reg.ARROWS.length, `${reg.ARROWS.length} arrows have unique ids`, 'duplicate arrow id');
    const missing = reg.ARROWS.flatMap((a) => [...reg.CONTRACT_FACETS.filter((f) => !a.contract[f]?.trim()).map((f) => `${a.id}.${f}`), ...(ids.has(a.from) && ids.has(a.to) ? [] : [`${a.id}.endpoints`])]);
    check(missing.length === 0, 'every arrow has a known from/to and all 7 contract facets filled', `incomplete arrows: ${missing.join(', ')}`);
    const mustExist = [
        ['email-intake', 'unified-intake-queue'], ['ats-source-scan', 'unified-intake-queue'], ['unified-intake-queue', 'opportunity-extraction'],
        ['opportunity-extraction', 'posting-enrichment'], ['posting-enrichment', 'canonical-postings'], ['canonical-postings', 'opportunity-ranking'],
        ['canonical-postings', 'ats-source-discovery'], ['ats-source-discovery', 'ats-source-scan'],
    ];
    const absent = mustExist.filter(([f, t]) => !reg.ARROWS.some((a) => a.from === f && a.to === t));
    check(absent.length === 0, 'the approved funnel and the independent Discovery loop are all represented as arrows', `missing arrows: ${JSON.stringify(absent)}`);
    check(JSON.stringify(reg.STAGE_STATUSES) === JSON.stringify(['pending', 'running', 'success', 'partial', 'failed', 'retry']), 'stage status vocabulary is pending/running/success/partial/failed/retry', 'status vocabulary changed');
    // 3. The generated contract doc has not drifted from the registry (and carries the version).
    const doc = existsSync(DOC_PATH) ? readFileSync(DOC_PATH, 'utf8') : '';
    check(doc === renderContractDoc(), 'docs/PIPELINE_STAGE_CONTRACTS.md matches the registry (no drift)', 'contract doc drifted; run: node scripts/gen-pipeline-contract-doc.ts');
    const scanScheduler = read('src/scan-scheduler.ts');
    check(/spawn\(process\.execPath, \[JOB\.spawns\]/.test(scanScheduler) && !/spawn\(process\.execPath, \["scan\.ts"\]/.test(scanScheduler), 'scan scheduler launches the registry-owned scanner entrypoint (no stale root path)');
    check(doc.includes(`(v${reg.PIPELINE_CONTRACT_VERSION})`), `contract doc carries version ${reg.PIPELINE_CONTRACT_VERSION}`, 'contract doc lacks the version');
    // 4. Jobs: unique keys/units/logs, files exist, and each layer spells the same names.
    const keys = reg.JOBS.map((j) => j.key);
    check(new Set(keys).size === keys.length && new Set(reg.JOBS.map((j) => j.unit)).size === keys.length && new Set(reg.JOBS.map((j) => j.logFile)).size === keys.length, 'job keys, units and log files are unique', 'duplicate job key/unit/log');
    check(JSON.stringify(reg.JOB_KEYS) === JSON.stringify(['gmail-intake', 'scan', 'rank', 'discovery']), 'persisted job keys: the four scheduler keys unchanged (retrieval-retry retired by Task #837; no rename without a migration)', `job keys changed: ${keys.join(',')}`);
    for (const j of reg.JOBS) {
        const filesOk = [j.schedulerFile, j.setupScript].every((f) => existsSync(join(ROOT, f)));
        check(filesOk && ids.has(j.currentStage) && ids.has(j.targetStage), `${j.key}: scheduler file, setup script and stages exist`, `${j.key}: missing file or unknown stage`);
        const setup = filesOk ? read(j.setupScript) : '';
        check(setup.includes(`"${j.unit}"`) && setup.includes(j.schedulerFile), `${j.key}: setup script installs ${j.unit} running ${j.schedulerFile}`, `${j.key}: setup script disagrees with registry (unit/entrypoint)`);
        const sched = filesOk ? read(j.schedulerFile) : '';
        const registryOwnedSpawn = /spawn\(process\.execPath, \[JOB\.spawns\]/.test(sched);
        check(sched.includes(`"${j.spawns}"`) || registryOwnedSpawn, `${j.key}: scheduler spawns ${j.spawns}`, `${j.key}: scheduler does not spawn ${j.spawns}`);
        check(read('package.json').includes(`"${j.schedulerFile}"`) || read('package.json').includes(j.schedulerFile), `${j.key}: package.json has a script for ${j.schedulerFile}`, `${j.key}: no package.json script runs ${j.schedulerFile}`);
    }
    // 5. The canonical PostgreSQL baseline creates exactly the registry's jobs.
    const conn = new DbDriver(dbPath);
    try {
        const rows = (await pgStmt(conn, 'SELECT job_key FROM scheduler_jobs ORDER BY job_key').all()).map((r) => r.job_key);
        check(JSON.stringify(rows) === JSON.stringify([...keys].sort()), `scheduler_jobs seeds exactly the registry jobs (${rows.join(', ')})`, `scheduler_jobs seeds ${rows.join(',')} but registry has ${keys.join(',')}`);
        const [gmail] = await pgStmt(conn, "SELECT mode, poll_interval_minutes, active_window_start, active_window_end FROM scheduler_jobs WHERE job_key = 'gmail-intake'").all();
        check(JSON.stringify(gmail) === JSON.stringify({ mode: 'interval', poll_interval_minutes: 10, active_window_start: '00:00', active_window_end: '23:59' }), 'email intake runs every 10 minutes around the clock by default', `email intake default schedule is ${JSON.stringify(gmail)}`);
    }
    finally {
        await conn.close();
    }
    // 6. API: GET /schedulers lists exactly the registry's jobs, each addressable by /schedulers/:name;
    //    openapi.json's name enum is the same list; an unknown name is still a 404.
    const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
    const { resetDbForTests } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'db.ts')).href);
    resetDbForTests();
    const app = buildServer();
    try {
        const host = { host: '127.0.0.1:4310' };
        const list = (await app.inject({ method: 'GET', url: '/schedulers', headers: host })).json();
        const apiNames = list.data.schedulers.map((s) => s.name);
        check(JSON.stringify(apiNames) === JSON.stringify(keys), `GET /schedulers returns the registry jobs in order (${apiNames.join(', ')})`, `API schedulers ${apiNames.join(',')} != registry ${keys.join(',')}`);
        for (const k of keys) {
            const one = await app.inject({ method: 'GET', url: `/schedulers/${k}`, headers: host });
            check(one.statusCode === 200 && one.json().data.name === k, `GET /schedulers/${k} resolves`, `GET /schedulers/${k} -> ${one.statusCode}`);
        }
        const nope = await app.inject({ method: 'GET', url: '/schedulers/nope', headers: host });
        check(nope.statusCode === 404, 'GET /schedulers/nope is still 404', `unknown scheduler -> ${nope.statusCode}`);
        const spec = JSON.parse(read('src/observability-api/openapi.json'));
        const enums = JSON.stringify(spec).match(/"enum":\s*\[\s*"gmail-intake"[^\]]*\]/g) ?? [];
        check(enums.length > 0 && enums.every((e) => JSON.stringify(JSON.parse(`{${e}}`).enum) === JSON.stringify(keys)), `openapi.json scheduler-name enum equals the registry (${enums.length} place(s))`, `openapi.json scheduler enum drifted: ${enums.join(' ; ')}`);
    }
    finally {
        await app.close();
        resetDbForTests();
    }
    // 7. Web: the web registry mirrors the backend one (package boundary: the web cannot import app/src).
    const web = await import(pathToFileURL(join(ROOT, 'web', 'src', 'lib', 'monitored-systems.ts')).href);
    check(JSON.stringify(web.SCHEDULER_NAMES) === JSON.stringify(keys), 'web SCHEDULER_NAMES equals the backend job keys', `web names ${web.SCHEDULER_NAMES.join(',')} != ${keys.join(',')}`);
    for (const j of reg.JOBS) {
        const def = web.systemDefByScheduler(j.key);
        check(def.id === j.systemId && def.label === j.uiLabel && web.schedulerLogFile(j.key) === j.logFile, `web registry mirrors ${j.key}: id '${def.id}', label '${def.label}', log '${j.logFile}'`, `web registry disagrees on ${j.key}: ${JSON.stringify({ id: def.id, label: def.label, log: web.schedulerLogFile(j.key) })} vs ${JSON.stringify({ id: j.systemId, label: j.uiLabel, log: j.logFile })}`);
    }
    const webIds = web.MONITORED_SYSTEM_DEFS.filter((d) => d.schedulerName).map((d) => d.schedulerName);
    check(JSON.stringify([...webIds].sort()) === JSON.stringify([...keys].sort()), 'every scheduler-backed web system maps to a registry job and vice versa', `web systems ${webIds.join(',')}`);
    // 8. Gate G2: no layer keeps its own literal list of job keys; only the two registries and this test may spell them.
    const { readdirSync, statSync } = await import('fs');
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
        if (['node_modules', '.next', '.next-prod', 'data', 'logs'].includes(n))
            return [];
        const full = join(dir, n);
        return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx|mjs)$/.test(n) ? [full] : [];
    });
    const ALLOWED = new Set(['src/lib/pipeline-registry.ts', 'src/lib/operational/monitored-systems.ts', 'web/src/lib/monitored-systems.ts']);
    const LITERAL_LIST = /"gmail-intake"\s*[,|]\s*"scan"|"scan"\s*[,|]\s*"rank"|'gmail-intake'\s*,\s*'scan'|"rank"\s*[,|]\s*"discovery"/;
    const offenders = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'web', 'src'))]
        .map((f) => f.slice(ROOT.length + 1))
        .filter((rel) => !ALLOWED.has(rel) && LITERAL_LIST.test(readFileSync(join(ROOT, rel), 'utf8')));
    check(offenders.length === 0, 'no source file outside the two registries spells a literal list of job keys', `literal job-key lists remain in: ${offenders.join(', ')}`);
}
finally {
    if (prevDb === undefined)
        delete process.env.SCOPE_DB;
    else
        process.env.SCOPE_DB = prevDb;
    releaseSandbox(sandbox);
}
