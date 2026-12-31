import { DbDriver } from "../src/db/driver.ts";
// tests/scan-stats-layout-guard.test.ts — guards the retired test-all.mjs monolith
// never returns (new tests are auto-discovered files, provider tests live in
// tests/providers/), plus scan.ts's scan-run persistence (scan_runs table),
// stats.ts's computeRunStats aggregation, checkFollowupsSchema validation,
// computePortalStats dead-streak tracking, and computeConsecutiveFailures.
//
// Extracted from the former monolithic test harness (Taiga SCOPE Story #2 / Task #14);
// retargeted when that harness was deleted (Taiga SCOPE Story #55 / Task #61).
import { existsSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { pass, fail, ROOT } from './helpers.mjs';

import { appendScanRunAsync, listScanRunsAsync, computeConsecutiveFailures, type ScanRunRow } from '../src/scan-run-store.ts';
console.log('\nTest layout guard (no monolithic harness; provider tests live in tests/providers/)');
try {
    // The monolithic harness is gone for good: tests are auto-discovered files run by
    // tests/run-suites.ts. Split the name so this guard never matches its own source.
    const retired = 'test-all' + '.mjs';
    if (!existsSync(join(ROOT, retired))) {
        pass('no monolithic test harness at the repo root (tests are auto-discovered)');
    }
    else {
        fail(`${retired} is back — add a tests/{name}.test.ts file instead (auto-discovered, no registration)`);
    }
    // Scan-run persistence (#1604 PR-2): one scan_runs row per run, in order.
    const runsDb = new DbDriver(':memory:');
    const counters = {
        timestamp: '2026-07-03T14:02:11Z', status: 'completed', companies: 45, boards: 3, found: 120,
        filteredTitle: 40, filteredTier: 5, filteredLocation: 20, filteredPostingAge: 3, filteredSalary: 2,
        filteredContent: 6, filteredCooldown: 1, dupes: 38, newAdded: 8, errors: 0,
        filteredBlacklist: 4, filteredVisa: 7, filteredPostedDate: 2,
    };
    await appendScanRunAsync(runsDb, counters);
    await appendScanRunAsync(runsDb, { ...counters, timestamp: '2026-07-04T09:00:00Z' });
    const runRows = await listScanRunsAsync(runsDb);
    if (runRows.length === 2
        && runRows[0].timestamp === '2026-07-03T14:02:11.000Z' && runRows[0].status === 'completed'
        && runRows[0].companies === 45 && runRows[0].boards === 3 && runRows[0].found === 120
        // filtered_blacklist + filtered_visa + filtered_posted_date + filtered_country_eligibility
        // land in the four trailing columns (last defaults to 0 — not supplied above).
        && runRows[0].filtered_blacklist === 4 && runRows[0].filtered_visa === 7
        && runRows[0].filtered_posted_date === 2 && runRows[0].filtered_country_eligibility === 0
        && runRows[1].timestamp === '2026-07-04T09:00:00.000Z') {
        pass('appendScanRunSummary records one scan_runs row per run, trailing counters in their own columns');
    }
    else {
        fail(`appendScanRunSummary wrong rows: ${JSON.stringify(runRows)}`);
    }
    await runsDb.close();
    // computeRunStats: bad-timestamp rows skipped, failed runs excluded from averages.
    const stats = await import(pathToFileURL(join(ROOT, 'src/analytics/stats.ts')).href);
    const zeroRun: ScanRunRow = {
        id: 0, timestamp: '', status: 'completed', companies: 45, boards: 3, found: 0, filtered_title: 0, filtered_tier: 0,
        filtered_location: 0, filtered_posting_age: 0, filtered_salary: 0, filtered_content: 0, filtered_cooldown: 0,
        dupes: 0, new_added: 0, errors: 0, filtered_blacklist: 0, filtered_visa: 0, filtered_posted_date: 0,
        filtered_country_eligibility: 0,
    };
    const runs: ScanRunRow[] = [
        { ...zeroRun, id: 1, timestamp: '2026-07-01T08:00:00Z', found: 100, filtered_title: 30, filtered_tier: 5, filtered_location: 20, filtered_salary: 2, filtered_content: 6, filtered_cooldown: 1, dupes: 30, new_added: 6 },
        { ...zeroRun, id: 2, timestamp: '2026-07-03T08:00:00Z', found: 140, filtered_title: 50, filtered_tier: 5, filtered_location: 20, filtered_salary: 2, filtered_content: 6, filtered_cooldown: 1, dupes: 46, new_added: 10, errors: 1 },
        { ...zeroRun, id: 3, timestamp: '2026-07-03T09:00:00Z', status: 'failed', errors: 1 },
        { ...zeroRun, id: 4, timestamp: 'not-a-date', found: 999 }, // malformed timestamp — must be skipped, not crash
    ];
    const r = stats.computeRunStats(runs);
    // filtered row1 = 30+5+20+2+6+1 = 64; row2 = 50+5+20+2+6+1 = 84; sum 148
    // found sum (completed only) = 240 → filterRemovalPct = 148/240 = 61.7
    // avgFound = 240/2 = 120; avgNew = (6+10)/2 = 8; failed run excluded from averages
    if (r.totalRuns === 3 && r.failedRuns === 1 && r.lastRunDate === '2026-07-03'
        && r.avgFoundPerRun === 120 && r.avgNewPerRun === 8 && r.filterRemovalPct === 61.7) {
        pass('computeRunStats aggregates scan_runs rows, skips a bad timestamp, excludes failed runs from averages');
    }
    else {
        fail(`computeRunStats wrong output: ${JSON.stringify(r)}`);
    }
    if (stats.computeRunStats([]) === null && stats.computeRunStats(null) === null && stats.computeRunStats(undefined) === null) {
        pass('computeRunStats returns null when no run was recorded');
    }
    else {
        fail('computeRunStats should return null for an empty/absent run list');
    }
    // checkFollowupsSchema: a malformed follow-ups table must be distinguishable
    // from an empty one (#2971). computeFollowupStats and followup-cadence.ts
    // both skip rows whose num/appNum don't parse, so a wrong column order
    // reports as zero follow-ups with no error — the case these assertions pin.
    const FUP_HEADER = '| num | appNum | date | company | role | channel | contact | notes |\n|-----|--------|------|---------|------|---------|---------|-------|\n';
    const goodFups = FUP_HEADER
        + '| 1 | 45 | 2026-08-03 | Acme Corp | Software Engineer | LinkedIn DM | A. Recruiter | scheduling nudge |\n'
        + '| 2 | 23 | 2026-08-03 | BigCo | Staff Engineer | Email reply | B. Hiring | feedback ask |\n';
    const goodSchema = stats.checkFollowupsSchema(goodFups);
    if (goodSchema.present && goodSchema.sawSeparator && goodSchema.dataRows === 2
        && goodSchema.parsed === 2 && goodSchema.unparsedLines.length === 0) {
        pass('checkFollowupsSchema accepts the documented column order');
    }
    else {
        fail(`checkFollowupsSchema wrong output for a valid table: ${JSON.stringify(goodSchema)}`);
    }
    // The real-world shape that regressed: plausible 6-column header, company
    // name where appNum belongs, so parseInt() returns NaN on every row.
    const wrongOrder = '| Date | Company | Tracker # | Channel | Type | Details |\n|------|---------|-----------|---------|------|---------|\n'
        + '| 2026-08-03 | Acme Corp | 45 | LinkedIn DM | Scheduling nudge | silent since Jul 28 |\n'
        + '| 2026-08-03 | BigCo | 23 | Email reply | Feedback ask | replied to rejection |\n';
    const wrongSchema = stats.checkFollowupsSchema(wrongOrder);
    const wrongStats = stats.computeFollowupStats(wrongOrder, new Map([[45, 'Applied']]));
    if (wrongSchema.dataRows === 2 && wrongSchema.parsed === 0
        && wrongSchema.unparsedLines.length === 2 && wrongStats.totalFollowups === 0) {
        pass('checkFollowupsSchema flags a wrong column order that computeFollowupStats silently reads as zero');
    }
    else {
        fail(`checkFollowupsSchema missed a wrong column order: ${JSON.stringify(wrongSchema)} / stats ${JSON.stringify(wrongStats)}`);
    }
    const partialSchema = stats.checkFollowupsSchema(goodFups + '| oops | BigCo | 2026-08-05 | x | y | z | w | v |\n');
    if (partialSchema.dataRows === 3 && partialSchema.parsed === 2 && partialSchema.unparsedLines.length === 1) {
        pass('checkFollowupsSchema reports partially-parseable tables with the offending line number');
    }
    else {
        fail(`checkFollowupsSchema wrong output for a partial table: ${JSON.stringify(partialSchema)}`);
    }
    // An absent file, an empty file, a header with no rows yet, and a table
    // missing its delimiter row are four different states and must not collapse.
    const absent = stats.checkFollowupsSchema(null);
    const headerOnly = stats.checkFollowupsSchema(FUP_HEADER);
    const noDelimiter = stats.checkFollowupsSchema('| num | appNum | date |\n| 1 | 45 | 2026-08-03 |\n');
    const pinsOnly = stats.checkFollowupsSchema('# Follow-Ups Tracker\n\n- next #56 2026-08-24 (set 2026-08-17)\n');
    if (!absent.present && absent.dataRows === 0
        && headerOnly.present && headerOnly.sawSeparator && headerOnly.dataRows === 0
        && noDelimiter.present && !noDelimiter.sawSeparator && noDelimiter.pipeLines === 2 && noDelimiter.dataRows === 0
        && pinsOnly.present && pinsOnly.pipeLines === 0) {
        pass('checkFollowupsSchema separates absent / header-only / missing-delimiter / pins-only files');
    }
    else {
        fail(`checkFollowupsSchema conflated empty-ish states: ${JSON.stringify({ absent, headerOnly, noDelimiter, pinsOnly })}`);
    }
    const portalsYml = 'tracked_companies:\n  - name: Acme\n  - name: GlobalCorp\n  - name: DeadInc\n  - name: NetworkDead\njob_boards: []';
    const ev = (company: string, status: string) => ({ timestamp: '2026-07-01T00:00:00Z', company, status });
    const portalHealth = [
        ev('DeadInc', 'slug_gone'), ev('DeadInc', 'slug_gone'), ev('DeadInc', 'slug_gone'),
        ev('NetworkDead', 'network'), ev('NetworkDead', 'network'), ev('NetworkDead', 'network'),
        ev('GlobalCorp', 'network'), ev('GlobalCorp', 'reachable'),
        ev('UnconfiguredDead', 'network'), ev('UnconfiguredDead', 'network'), ev('UnconfiguredDead', 'network'),
    ];
    const p = stats.computePortalStats(portalsYml, null, [], portalHealth);
    if (p && p.persistentlyDead === 2) {
        pass('computePortalStats tracks persistentlyDead count from source_health_events streaks');
    }
    else {
        fail('computePortalStats failed to compute persistentlyDead streaks');
    }
    const pNull = stats.computePortalStats(portalsYml, null, [], null);
    if (pNull && pNull.persistentlyDead === 0) {
        pass('computePortalStats gracefully handles a missing health history');
    }
    else {
        fail('computePortalStats failed on a missing health history');
    }
    // auth/server/unknown statuses count toward the persistent-dead streak too
    // (previously they were recorded as 'reachable' and never escalated): a WAF
    // 403ing the scanner every run is coverage decay exactly like a dead slug.
    const portalsYml2 = 'tracked_companies:\n  - name: WafBlocked\n  - name: FlakyServer\njob_boards: []';
    const authHealth = [
        ev('WafBlocked', 'auth'), ev('WafBlocked', 'auth'), ev('WafBlocked', 'auth'),
        ev('FlakyServer', 'server'),
        ev('FlakyServer', 'reachable'), // recovery resets the streak
        ev('FlakyServer', 'server'),
    ];
    const p2 = stats.computePortalStats(portalsYml2, null, [], authHealth);
    if (p2 && p2.persistentlyDead === 1) {
        pass('computePortalStats counts auth/server streaks as persistently dead; recovery resets');
    }
    else {
        fail(`computePortalStats auth/server streaks wrong: ${JSON.stringify(p2?.persistentlyDead)}`);
    }
    // computeConsecutiveFailures (src/scan-run-store.ts, shared by scan.ts and
    // stats.ts) — the inverted rule at the source: any non-healthy status
    // increments, reachable/empty reset, legacy statuses compute as before.
    const streaks = computeConsecutiveFailures([
        { company: 'A', status: 'auth' },
        { company: 'A', status: 'auth' },
        { company: 'A', status: 'auth' },
        { company: 'B', status: 'server' },
        { company: 'B', status: 'empty' }, // empty is healthy → resets
        { company: 'C', status: 'slug_gone' }, // legacy status still counts
        { company: 'C', status: 'network' },
        { company: 'D', status: 'reachable' },
    ]);
    if (streaks.get('A') === 3 && streaks.get('B') === 0 && streaks.get('C') === 2 && streaks.get('D') === 0) {
        pass('computeConsecutiveFailures: auth/server/unknown count, reachable/empty reset, legacy statuses unchanged');
    }
    else {
        fail(`computeConsecutiveFailures wrong streaks: ${JSON.stringify([...streaks])}`);
    }
}
catch (e) {
    fail(`test layout guard: ${e.message}`);
}
