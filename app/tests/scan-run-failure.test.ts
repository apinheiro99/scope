import { DbDriver } from "../src/db/driver.ts";
// Failure-path writes for scan_runs (#2643): a run that dies after the sweep
// has started must leave a `failed` row carrying the counters accumulated so
// far, so stats.ts trends can exclude it instead of never seeing it
// (survivorship bias). Dry runs and pre-sweep exits register no snapshot, so
// they keep leaving no trace. Rows live in the scan db's scan_runs table
// (Taiga SCOPE Story #73 / Task #81); every test uses its own in-memory db.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { listScanRunsAsync, type ScanRunRow } from '../src/scan-run-store.ts';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const scan = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);
const stats = await import(pathToFileURL(join(ROOT, 'src/analytics/stats.ts')).href);
const COUNTERS = {
    timestamp: '2026-08-09T10:00:00Z',
    companies: 40, boards: 2, found: 123,
    filteredTitle: 5, filteredTier: 0, filteredLocation: 1, filteredPostingAge: 0,
    filteredSalary: 0, filteredContent: 0, filteredCooldown: 0,
    dupes: 7, newAdded: 0, errors: 3,
    filteredBlacklist: 0, filteredVisa: 0, filteredPostedDate: 0,
    filteredCountryEligibility: 0,
};
test('writeRunFailureRow appends a failed row from the registered snapshot, once', async () => {
    const db = new DbDriver(':memory:');
    scan.registerRunFailureSnapshot(() => ({ ...COUNTERS }));
    assert.equal(await scan.writeRunFailureRow('failed', db), true);
    const rows = await listScanRunsAsync(db);
    assert.equal(rows.length, 1, 'exactly one row');
    assert.equal(rows[0].status, 'failed');
    assert.equal(rows[0].found, 123);
    assert.equal(rows[0].new_added, 0);
    assert.equal(rows[0].errors, 3);
    // The snapshot is consumed: a second failure signal (e.g. SIGINT handler
    // followed by the fatal catch) must not double-write.
    assert.equal(await scan.writeRunFailureRow('failed', db), false);
    assert.equal((await listScanRunsAsync(db)).length, 1);
    await db.close();
});
test('writeRunFailureRow is a no-op when no snapshot is registered', async () => {
    const db = new DbDriver(':memory:');
    scan.registerRunFailureSnapshot(null);
    assert.equal(await scan.writeRunFailureRow('failed', db), false);
    assert.equal((await listScanRunsAsync(db)).length, 0, 'no row recorded for an unregistered run');
    await db.close();
});
test('clearing the snapshot (success path) disarms the failure write', async () => {
    const db = new DbDriver(':memory:');
    scan.registerRunFailureSnapshot(() => ({ ...COUNTERS }));
    scan.registerRunFailureSnapshot(null);
    assert.equal(await scan.writeRunFailureRow('failed', db), false);
    assert.equal((await listScanRunsAsync(db)).length, 0);
    await db.close();
});
test('a throwing snapshot never masks the original failure', async () => {
    const db = new DbDriver(':memory:');
    scan.registerRunFailureSnapshot(() => { throw new Error('counters gone'); });
    assert.equal(await scan.writeRunFailureRow('failed', db), false, 'best-effort: swallowed');
    assert.equal((await listScanRunsAsync(db)).length, 0);
    await db.close();
});
test('computeRunStats excludes any non-completed status from averages, counts it in failedRuns', () => {
    const base: ScanRunRow = {
        id: 0, timestamp: '', status: 'completed', companies: 40, boards: 2, found: 0, filtered_title: 0, filtered_tier: 0,
        filtered_location: 0, filtered_posting_age: 0, filtered_salary: 0, filtered_content: 0, filtered_cooldown: 0,
        dupes: 0, new_added: 0, errors: 0, filtered_blacklist: 0, filtered_visa: 0, filtered_posted_date: 0,
        filtered_country_eligibility: 0,
    };
    const r = stats.computeRunStats([
        { ...base, id: 1, timestamp: '2026-08-01T09:00:00Z', found: 100, filtered_title: 10, dupes: 5, new_added: 8 },
        { ...base, id: 2, timestamp: '2026-08-02T09:00:00Z', status: 'failed', found: 3, errors: 1 },
        { ...base, id: 3, timestamp: '2026-08-03T09:00:00Z', status: 'aborted', found: 7 },
    ]);
    assert.equal(r.totalRuns, 3);
    assert.equal(r.failedRuns, 2, 'failed AND aborted both count as non-completed');
    assert.equal(r.avgFoundPerRun, 100, 'averages over completed rows only');
    assert.equal(r.avgNewPerRun, 8);
});
