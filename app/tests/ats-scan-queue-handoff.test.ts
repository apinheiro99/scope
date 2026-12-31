import { pgStmt } from "./support/pg-test-sql.ts";
// tests/ats-scan-queue-handoff.test.ts — Taiga SCOPE Story #192 / Task #215 (Epic #186,
// ADR-0043 arrow A2, ADR-0044). The real `scan.ts` runs in a throw-away cwd against the
// recorded local-parser boards of the filter-mix fixture and the test reads back what the
// Unified Intake Queue holds: one `ats` envelope per source that returned jobs, completed
// only after the offers are persisted, never written by --dry-run, and an envelope stranded
// by an earlier run is NOT reinterpreted by the next one (Issue #242): it is closed explicitly. Never opens the operational DB.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pass, fail, rmSync, NODE, ROOT } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enqueueIntakeItem, getIntakeItemByKey } from '../src/intake-queue-store.ts';
import { buildAtsQueueItem, parseAtsEnvelope, ATS_COLLECTOR, ATS_ENVELOPE_CONTENT_TYPE } from '../src/ats-scan-envelope.ts';
import { claimAtsItems, completeAtsItems } from '../src/opportunity-extraction-ats.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const TRACKER = '# Applications Tracker\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n|---|------|---------|------|-------|--------|-----|--------|-------|\n';
const board = (name: string, company: string) => `  - name: ${company}
    careers_url: https://boards.example.com/${name}
    parser:
      command: node
      script: tests/fixtures/ats-filter-mix-board.ts
      args: ["--board", "${name}"]
`;
const PORTALS = `title_filter:
  positive:
    - "Strategic Finance"
tracked_companies:
${board('mix', 'Mix Co')}${board('broken', 'Broken Co')}${board('empty', 'Empty Co')}`;
const dirs: string[] = [];
function newDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ats-queue-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'applications.md'), TRACKER);
    writeFileSync(join(dir, 'portals.yml'), PORTALS);
    return dir;
}
function scan(dir: string, args: string[] = []) {
    // Every DB-bearing path is the sandbox DB (never the operational PostgreSQL test database): scope and pipeline share it.
    const sandboxDb = join(dir, 'data', 'scope-test');
    const env: NodeJS.ProcessEnv = { ...process.env, SCOPE_PORTALS: join(dir, 'portals.yml'), SCOPE_DB: sandboxDb, SCOPE_PIPELINE_DB: sandboxDb };
    for (const name of ['SCOPE_PROFILE', 'SCOPE_PIPELINE', 'SCOPE_SCAN_HISTORY'])
        delete env[name];
    return spawnSync(NODE, [join(ROOT, 'src/scan/legacy-scan.ts'), ...args], { cwd: dir, env, encoding: 'utf8', timeout: 180000 });
}
async function rows(dir: string, sql: string): Record<string, any>[] {
    const db = new DbDriver(join(dir, 'data', 'scope-test'));
    try {
        return pgStmt(db, sql).all() as Record<string, any>[];
    }
    finally {
        await db.close();
    }
}
try {
    // --- envelope contract ---------------------------------------------------
    const payload = { runId: 'r1', sourceName: 'greenhouse-api', providerId: 'greenhouse', target: { name: 'Acme', isBoard: false, careersUrl: null, sourceRegistryId: 7 }, fetchedAt: '2026-10-10T00:00:00.000Z', jobs: [{ title: 'A', postedAt: 1760000000000, salary: { min: 1, max: 2 } }] };
    const built = buildAtsQueueItem(payload, 3);
    check(built.sourceKind === 'ats' && built.collector === ATS_COLLECTOR && built.contentType === ATS_ENVELOPE_CONTENT_TYPE && built.providerHint === 'greenhouse' && built.originRef === 'r1/3/Acme', 'the envelope is an ats item with the provider as hint and a per-run, per-source key');
    check(JSON.stringify(parseAtsEnvelope(built)) === JSON.stringify(payload), 'an envelope round-trips through its serialized payload without losing a job field');
    // --- one envelope per source that returned jobs --------------------------
    const applied = newDir();
    const first = scan(applied);
    check(first.status === 0, 'the scan exits 0');
    const items = await rows(applied, 'SELECT source_kind, collector, provider_hint, status, extraction_status, attempts, lease_owner, payload FROM intake_items ORDER BY intake_id');
    check(items.length === 1, `one envelope for the one source that returned jobs; the empty and the crashing sources hand over nothing (${items.length})`);
    check(items[0]?.source_kind === 'ats' && items[0]?.provider_hint === 'local-parser' && items[0]?.collector === ATS_COLLECTOR, 'the envelope carries its provenance (kind, provider, collector)');
    check(JSON.parse(items[0]?.payload ?? '{}').jobs?.length === 9, 'the envelope holds all 9 jobs as fetched, before any filter');
    check(items[0]?.status === 'success' && items[0]?.extraction_status === 'ok' && items[0]?.attempts === 1 && items[0]?.lease_owner === null, 'the item ends success/ok after one attempt with its lease released');
    check((await rows(applied, 'SELECT COUNT(*) AS n FROM postings WHERE queue_state = \'pending\''))[0].n === 6, 'the offers reach the posting queue through the queue consumer (6 pending: 9 fetched, 1 off-title, 2 duplicates)');
    // --- re-collection is a new envelope, never an overwrite -----------------
    scan(applied);
    check((await rows(applied, 'SELECT COUNT(*) AS n FROM intake_items'))[0].n === 2, 'a second run enqueues its own envelope (every run re-evaluates what it fetched)');
    // --- dry-run never touches the queue ------------------------------------
    const dry = newDir();
    const dryRun = scan(dry, ['--dry-run']);
    let tableRows = -1;
    try {
        tableRows = (await rows(dry, 'SELECT COUNT(*) AS n FROM intake_items'))[0].n;
    }
    catch {
        tableRows = 0;
    }
    check(dryRun.status === 0 && tableRows === 0, '--dry-run writes nothing to the queue');
    // --- an envelope stranded by a crashed run is never reinterpreted by a later run (Issue #242) ---
    const stranded = newDir();
    scan(stranded, ['--company', 'no-such-company']); // creates and migrates the database, fetches nothing
    const db = new DbDriver(join(stranded, 'data', 'scope-test'));
    const ghostEnvelope = (runId: string, name: string) => buildAtsQueueItem({ runId, sourceName: 'local-parser', providerId: 'local-parser', target: { name, isBoard: false, careersUrl: `https://boards.example.com/${name}`, sourceRegistryId: null }, fetchedAt: '2026-10-09T00:00:00.000Z', jobs: [{ title: 'Strategic Finance Lead', url: `https://boards.example.com/${name}/1`, company: name, location: 'Remote' }] }, 0);
    await enqueueIntakeItem(db, { ...ghostEnvelope('crashed', 'ghost'), collectedAt: '2026-10-09T00:00:00.000Z' });
    await enqueueIntakeItem(db, ghostEnvelope('alive', 'young')); // collected just now: may belong to a live run
    await db.close();
    scan(stranded, ['--company', 'no-such-company']);
    const ghost = (await rows(stranded, "SELECT status, payload IS NOT NULL AS kept, last_error FROM intake_items WHERE origin_ref = 'crashed/0/ghost'"))[0];
    check(ghost?.status === 'failed' && JSON.parse(ghost.last_error).class === 'superseded_run' && JSON.parse(ghost.last_error).retryable === false, 'an envelope left by an earlier run is closed explicitly as failed (superseded_run), not extracted');
    check(ghost?.kept === 1, 'the superseded envelope keeps its payload (no deletion before the retention decision)');
    check((await rows(stranded, "SELECT COUNT(*) AS n FROM posting_sources WHERE canonical_url LIKE 'https://boards.example.com/ghost/%'"))[0].n === 0, 'its offers are not reinterpreted under the later run: nothing becomes a posting');
    check((await rows(stranded, "SELECT status FROM intake_items WHERE origin_ref = 'alive/0/young'"))[0].status === 'pending', 'an envelope younger than a lease (possibly a live run) is left alone');
    // --- claim/complete semantics of the bridge ------------------------------
    const unit = new DbDriver(join(stranded, 'data', 'unit.db'));
    await enqueueIntakeItem(unit, buildAtsQueueItem(payload, 0));
    await enqueueIntakeItem(unit, { sourceKind: 'email', originRef: 'm1', collector: 'gmail-intake@1', contentType: 'x', payload: '{}' });
    const drain = await claimAtsItems(unit, 'r1');
    check(drain.items.length === 1 && parseAtsEnvelope(drain.items[0]).target.name === 'Acme', 'the consumer claims only ats items and never an email one');
    await enqueueIntakeItem(unit, buildAtsQueueItem({ ...payload, runId: 'other-run' }, 1));
    check((await claimAtsItems(unit, 'r1')).items.length === 0, 'a run claims only the envelopes it collected');
    const summary = await completeAtsItems(unit, drain.owner, [{ intakeId: drain.items[0].intakeId, error: 'boom' }]);
    const failed = await getIntakeItemByKey(unit, 'ats', 'r1/0/Acme');
    check(summary.failed === 1 && failed?.status === 'failed' && failed?.lastError?.class === 'extraction_error' && failed?.lastError?.stage === 'opportunity-extraction', 'an envelope whose extraction threw ends failed with a structured error');
    const lost = await completeAtsItems(unit, 'someone-else', [{ intakeId: drain.items[0].intakeId, error: 'late' }]);
    check(lost.leaseLost === 1, 'a worker that does not hold the lease writes nothing');
    await unit.close();
}
finally {
    for (const d of dirs)
        rmSync(d, { recursive: true, force: true });
}
