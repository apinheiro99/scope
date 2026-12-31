// tests/tracker-report-links-and-reservations.test.ts — tracker report-link
// normalization (#760) and the reserve-report-num.mjs allocator (env override,
// range reservation, collision/occupancy handling, concurrent disjointness,
// release, and validation).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { execFileSync, spawn } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, warn, run, rmSync, ROOT, NODE } from './helpers.mjs';
import { seedTrackerDb } from './support/tracker-fixture.ts';

// Local to this suite (mirrors test-all.mjs's own readFile helper): reads a
// file relative to ROOT, transparently following a one-line "../relative/path"
// symlink-style redirect content if present.
function readFile(path) {
  const fullPath = join(ROOT, path);
  let content = readFileSync(fullPath, 'utf-8');
  if (content.trim().startsWith('..') && content.trim().split('\n').length === 1) {
    const target = join(dirname(fullPath), content.trim());
    if (existsSync(target)) {
      content = readFileSync(target, 'utf-8');
    }
  }
  return content;
}

// ── 12. TRACKER REPORT LINK NORMALIZATION (#760) ────────────────

console.log('\n12. Tracker report-link normalization');

try {
  const { normalizeReportLink } = await import(pathToFileURL(join(ROOT, 'src/tracker/links.mjs')).href);
  const repo = '/repo';
  const dataDir = join(repo, 'data');

  // data/ layout: root-relative TSV link → ../reports/...
  const fromTsv = normalizeReportLink('[12](reports/012-acme-2026-01-04.md)', dataDir, repo);
  if (fromTsv === '[12](../reports/012-acme-2026-01-04.md)') {
    pass('data/ layout: root-relative link rewritten to ../reports/...');
  } else {
    fail(`data/ layout normalization wrong: ${fromTsv}`);
  }

  // Idempotent: re-running on an already-normalized link must not double-prefix
  const twice = normalizeReportLink(fromTsv, dataDir, repo);
  if (twice === fromTsv) {
    pass('normalization is idempotent (no double-prefix on re-run)');
  } else {
    fail(`normalization not idempotent: ${twice}`);
  }

  // Root layout: tracker at repo root → link stays reports/...
  const atRoot = normalizeReportLink('[12](reports/012-acme-2026-01-04.md)', repo, repo);
  if (atRoot === '[12](reports/012-acme-2026-01-04.md)') {
    pass('root layout: link stays root-relative reports/...');
  } else {
    fail(`root layout normalization wrong: ${atRoot}`);
  }

  // Non-report links are left untouched — including external URLs that happen
  // to contain an embedded "/reports/" segment (must not be rewritten).
  const other = normalizeReportLink('[site](https://example.com/reports/foo.md)', dataDir, repo);
  if (other === '[site](https://example.com/reports/foo.md)') {
    pass('non-report links (incl. URLs with embedded /reports/) are left untouched');
  } else {
    fail(`non-report link altered: ${other}`);
  }

  const pipelineProcessed = normalizeReportLink('[12](reports/012-acme-2026-01-04.md)', join(repo, 'data'), repo);
  if (pipelineProcessed === '[12](../reports/012-acme-2026-01-04.md)') {
    pass('pipeline processed links are relative to data/pipeline.md (#1126)');
  } else {
    fail(`pipeline processed link normalization wrong (#1126): ${pipelineProcessed}`);
  }

  const { resolveReportPath } = await import(pathToFileURL(join(ROOT, 'src/followup/cadence.ts')).href);
  const followupTmp = mkdtempSync(join(tmpdir(), 'scope-followup-link-'));
  try {
    mkdirSync(join(followupTmp, 'data'), { recursive: true });
    mkdirSync(join(followupTmp, 'reports'), { recursive: true });
    const reportFile = join(followupTmp, 'reports', '012-acme-2026-01-04.md');
    writeFileSync(reportFile, '# fixture\n');
    const appsFile = join(followupTmp, 'data', 'applications.md');
    const resolved = resolveReportPath('[12](../reports/012-acme-2026-01-04.md)', appsFile, followupTmp);
    if (resolved === 'reports/012-acme-2026-01-04.md') {
      pass('follow-up reportPath is repo-root relative for data/ tracker links (#1126)');
    } else {
      fail(`follow-up reportPath wrong (#1126): ${resolved}`);
    }
    const escaped = resolveReportPath('[99](../../outside.md)', appsFile, followupTmp);
    if (escaped === null) {
      pass('follow-up reportPath rejects links outside reports/ (#1126)');
    } else {
      fail(`follow-up reportPath allowed escaped link (#1126): ${escaped}`);
    }
  } finally {
    rmSync(followupTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`tracker-link normalization tests crashed: ${e.message}`);
}

// ── RESERVE-REPORT-NUM RANGE RESERVATION (#1426) ────────────────
// Manual multi-agent fan-outs need N report numbers up front. --count N
// reserves a contiguous range (per-slot atomic sentinels); tests run against
// a temp dir via the SCOPE_REPORTS_DIR override.
console.log('\n🧪 Testing reserve-report-num env override and range reservation...');
try {
  const RESERVE = join(ROOT, 'src/reports/reserve-number.mjs');
  // Reservations live in the canonical DB (ADR-0010/ADR-0092). This suite injects an explicit
  // throw-away PostgreSQL target; production never falls back to scope-test.
  const scopeDbFor = (dir) => join(dir, 'scope-test');
  const reserveRun = (args, dir, tracker = join(dir, 'applications.md')) => execFileSync(NODE, [RESERVE, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, SCOPE_REPORTS_DIR: dir, SCOPE_TRACKER: tracker, SCOPE_DB: scopeDbFor(dir) },
  }).trim();
  const { openStore: openReserveDb, getReservation, claimNumber } = await import(pathToFileURL(join(ROOT, 'lib', 'report-reservation-store.mjs')).href);
  // Pre-seeds a reservation directly (mirrors "pre-place a foreign sentinel
  // file" from the pre-PostgreSQL version of this suite).
  const seedReservation = async (dir, num) => {
    const conn = await openReserveDb(scopeDbFor(dir));
    try {
      await claimNumber(conn, num, { token: 'not-a-foreign-test-seed', pid: process.pid });
    } finally {
      await conn.close();
    }
  };
  const reservationExists = async (dir, num) => {
    const conn = await openReserveDb(scopeDbFor(dir));
    try {
      return await getReservation(conn, Number(num)) != null;
    } finally {
      await conn.close();
    }
  };

  // Importing the module must expose the same allocator used by the CLI,
  // without running the CLI as an import side effect.
  const apiTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-api-'));
  const apiTracker = join(apiTmp, 'applications.md');
  const apiDbPath = scopeDbFor(apiTmp);
  const apiProbe = execFileSync(NODE, ['--input-type=module', '--eval', `
    const api = await import(${JSON.stringify(pathToFileURL(RESERVE).href)});
    const store = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'lib', 'report-reservation-store.mjs')).href)});
    const dbPath = process.env.SCOPE_DB;
    const tokenFor = async (num) => {
      const conn = await store.openStore(dbPath);
      try { return (await store.getReservation(conn, num))?.token ?? null; } finally { await conn.close(); }
    };
    const existsFor = async (num) => {
      const conn = await store.openStore(dbPath);
      try { return await store.getReservation(conn, num) != null; } finally { await conn.close(); }
    };
    const nums = await api.reserveReportNumbers(1, {
      reportsDir: process.env.SCOPE_REPORTS_DIR,
      trackerPath: process.env.SCOPE_TRACKER,
    });
    const firstToken = await tokenFor(1);
    await api.releaseReportNumbers(nums, {
      reportsDir: process.env.SCOPE_REPORTS_DIR,
      trackerPath: process.env.SCOPE_TRACKER,
    });
    const replacement = await api.reserveReportNumbers(1, {
      reportsDir: process.env.SCOPE_REPORTS_DIR,
      trackerPath: process.env.SCOPE_TRACKER,
    });
    const replacementToken = await tokenFor(1);
    await api.releaseReportNumbers(nums, {
      reportsDir: process.env.SCOPE_REPORTS_DIR,
      trackerPath: process.env.SCOPE_TRACKER,
    });
    const replacementPreserved = await existsFor(1);
    await api.releaseReportNumbers(replacement, {
      reportsDir: process.env.SCOPE_REPORTS_DIR,
      trackerPath: process.env.SCOPE_TRACKER,
    });
    console.log(JSON.stringify({
      nums,
      formatted: api.formatReportNumber(nums[0]),
      firstToken,
      replacementToken,
      replacementPreserved,
      replacementCleaned: !(await existsFor(1)),
    }));
  `], {
    encoding: 'utf-8',
    env: { ...process.env, SCOPE_REPORTS_DIR: apiTmp, SCOPE_TRACKER: apiTracker, SCOPE_DB: apiDbPath },
  }).trim();
  let apiResult = null;
  try { apiResult = JSON.parse(apiProbe); } catch {}
  if (apiResult?.nums?.[0] === 1 && apiResult.formatted === '001'
      && apiResult.firstToken && apiResult.replacementToken
      && apiResult.firstToken !== apiResult.replacementToken
      && apiResult.replacementPreserved && apiResult.replacementCleaned) {
    pass('reserve-report-num token ownership prevents stale cleanup from deleting a replacement claim');
  } else {
    fail(`reserve-report-num import API failed: ${apiProbe}`);
  }
  rmSync(apiTmp, { recursive: true, force: true });

  const trackerParseApi = await import(pathToFileURL(join(ROOT, 'src/tracker/parse.mjs')).href);
  const complexLinkNums = trackerParseApi.extractTrackerReportNumbers(
    '[22](../reports/021-acme_(us)-2026-07-15.md "US role")',
  );
  const angleLinkNums = trackerParseApi.extractTrackerReportNumbers(
    '[23](<../reports/023-acme role-(eu)-2026-07-15.md> \'EU role\')',
  );
  if (complexLinkNums.join(',') === '22,21' && angleLinkNums.join(',') === '23') {
    pass('tracker report-link parsing supports balanced parentheses, spaces, and optional titles');
  } else {
    fail(`complex tracker report links parsed incorrectly: ${complexLinkNums} / ${angleLinkNums}`);
  }

  const reserveTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-'));
  const single = reserveRun([], reserveTmp);
  const singleReserved = await reservationExists(reserveTmp, 1);
  if (single === '001' && singleReserved) {
    pass('SCOPE_REPORTS_DIR override redirects the reservation to the temp dir\'s db');
  } else {
    fail(`env override failed: stdout=${single}, reserved in tmp db=${singleReserved}`);
  }
  rmSync(reserveTmp, { recursive: true, force: true });

  // Tracker IDs and linked report IDs are occupied even when their report
  // files are missing (for example after a partial sync or manual archive).
  const trackerTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-tracker-'));
  mkdirSync(join(trackerTmp, 'reports'));
  const trackerFile = join(trackerTmp, 'applications.md');
  writeFileSync(trackerFile,
    '# Applications Tracker\n\n' +
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
    '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
    '| 7 | 2026-01-01 | Acme | Engineer | 4.0/5 | Evaluated | ❌ | [12](../reports/012-acme-2026-01-01.md) | fixture |\n');
  seedTrackerDb({ tracker: trackerFile, db: scopeDbFor(join(trackerTmp, 'reports')) });
  const afterTracker = reserveRun([], join(trackerTmp, 'reports'), trackerFile);
  if (afterTracker === '013') {
    pass('reservation accounts for tracker row IDs and linked report IDs');
  } else {
    fail(`tracker-aware reservation produced ${afterTracker}, expected 013`);
  }
  rmSync(trackerTmp, { recursive: true, force: true });

  // Formatting is a minimum width, not a three-digit ceiling.
  const fourDigitTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-4digit-'));
  mkdirSync(join(fourDigitTmp, 'reports'));
  const fourDigitTracker = join(fourDigitTmp, 'applications.md');
  writeFileSync(fourDigitTracker,
    '# Applications Tracker\n\n' +
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
    '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
    '| 1000 | 2026-01-01 | Acme | Engineer | 4.0/5 | Evaluated | ❌ | — | fixture |\n');
  seedTrackerDb({ tracker: fourDigitTracker, db: scopeDbFor(join(fourDigitTmp, 'reports')) });
  const fourDigit = reserveRun([], join(fourDigitTmp, 'reports'), fourDigitTracker);
  if (fourDigit === '1001' && await reservationExists(join(fourDigitTmp, 'reports'), 1001)) {
    pass('reservation continues beyond 999 without truncation or reset');
  } else {
    fail(`four-digit reservation produced ${fourDigit}, expected 1001`);
  }
  rmSync(fourDigitTmp, { recursive: true, force: true });

  const unsafeRangeTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-unsafe-range-'));
  const unsafeRangeReports = join(unsafeRangeTmp, 'reports');
  const unsafeRangeTracker = join(unsafeRangeTmp, 'applications.md');
  mkdirSync(unsafeRangeReports);
  writeFileSync(
    join(unsafeRangeReports, `${Number.MAX_SAFE_INTEGER - 1}-existing.md`),
    '# fixture',
  );
  const allocatorApi = await import(`${pathToFileURL(RESERVE).href}?unsafe-range=${Date.now()}`);
  const unsafeRangeDbPath = scopeDbFor(unsafeRangeTmp);
  let unsafeRangeError = null;
  try {
    await allocatorApi.reserveReportNumbers(2, {
      reportsDir: unsafeRangeReports,
      trackerPath: unsafeRangeTracker,
      dbPath: unsafeRangeDbPath,
    });
  } catch (err) {
    unsafeRangeError = err;
  }
  let unsafeRangeLeaked = false;
  {
    const conn = await openReserveDb(unsafeRangeDbPath);
    try {
      unsafeRangeLeaked = Number((await conn.query('SELECT COUNT(*) AS n FROM report_reservations'))[0]?.n ?? 0) > 0;
    } finally {
      await conn.close();
    }
  }
  if (unsafeRangeError instanceof RangeError && !unsafeRangeLeaked) {
    pass('unsafe report-number ranges fail before creating a partial sentinel');
  } else {
    fail(`unsafe range guard failed: error=${unsafeRangeError?.message}, leaked=${unsafeRangeLeaked}`);
  }
  rmSync(unsafeRangeTmp, { recursive: true, force: true });

  const evaluatorSources = ['src/cli/eval/ollama.ts', 'src/cli/eval/openai.ts', 'src/cli/eval/gemini.ts', 'src/cli/eval/openrouter.ts']
    .map(name => [name, readFile(name)]);
  const unmigratedEvaluators = evaluatorSources
    .filter(([, source]) => !/reservedNumbers\s*=\s*await\s+reserveReportNumbers\s*\(/.test(source)
      || !/await\s+releaseReportNumbers\s*\(\s*reservedNumbers\b/.test(source)
      || /function\s+nextReport(?:Number|Num)\s*\(/.test(source))
    .map(([name]) => name);
  if (unmigratedEvaluators.length === 0) {
    pass('all headless evaluators use the shared atomic report allocator');
  } else {
    fail(`headless evaluators still carry private max+1 allocators: ${unmigratedEvaluators.join(', ')}`);
  }

  // --count N: contiguous range from an empty dir.
  const rangeTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-range-'));
  const range = reserveRun(['--count', '3'], rangeTmp);
  const rangeSentinels = (await Promise.all([1, 2, 3].map(n => reservationExists(rangeTmp, n)))).every(Boolean);
  if (range === '001-003' && rangeSentinels) {
    pass('--count 3 reserves contiguous range and prints START-END');
  } else {
    fail(`--count 3 produced stdout=${range}, all sentinels=${rangeSentinels}`);
  }

  // --count N continues after existing reports.
  writeFileSync(join(rangeTmp, '007-acme-2026-07-02.md'), '# stub');
  const afterExisting = reserveRun(['--count', '2'], rangeTmp);
  if (afterExisting === '008-009') {
    pass('--count starts range after highest existing slot');
  } else {
    fail(`--count after existing report produced ${afterExisting}, expected 008-009`);
  }

  // --count 1 keeps the single-number output format (backwards compatible).
  const countOne = reserveRun(['--count', '1'], rangeTmp);
  if (countOne === '010') {
    pass('--count 1 prints single number without dash');
  } else {
    fail(`--count 1 produced ${countOne}, expected 010`);
  }
  rmSync(rangeTmp, { recursive: true, force: true });

  // Collision mid-range: pre-place a sentinel at 007 with existing max 005.
  // maxSlot() counts RESERVED sentinels as occupied, so a foreign sentinel at
  // 007 bases the range past it (008-) — no slot below is ever attempted.
  // (The rollback path is exercised by the next test, not this one.)
  const collideTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-collide-'));
  writeFileSync(join(collideTmp, '005-acme-2026-07-02.md'), '# stub');
  await seedReservation(collideTmp, 7);
  const collided = reserveRun(['--count', '3'], collideTmp);
  const leaked006 = await reservationExists(collideTmp, 6);
  const foreign007 = await reservationExists(collideTmp, 7);
  if (collided === '008-010' && !leaked006 && foreign007) {
    pass('--count treats a foreign sentinel as occupied and bases the range past it');
  } else {
    fail(`sentinel-as-occupied: stdout=${collided} (want 008-010), 006 sentinel=${leaked006}, foreign 007 kept=${foreign007}`);
  }
  rmSync(collideTmp, { recursive: true, force: true });

  // Existing four-digit report names participate in the same occupancy scan.
  const highRangeTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-high-range-'));
  writeFileSync(join(highRangeTmp, '999-acme-2026-07-02.md'), '# stub');
  writeFileSync(join(highRangeTmp, '1001-taken.md'), '# stub');
  const highRange = reserveRun(['--count', '3'], highRangeTmp);
  const skipped1000 = !(await reservationExists(highRangeTmp, 1000));
  const blocker1001 = existsSync(join(highRangeTmp, '1001-taken.md'));
  const reservedHighRange = (await Promise.all([1002, 1003, 1004].map(n => reservationExists(highRangeTmp, n)))).every(Boolean);
  if (highRange === '1002-1004' && skipped1000 && blocker1001 && reservedHighRange) {
    pass('four-digit report files advance a contiguous range without truncation');
  } else {
    fail(`four-digit range: stdout=${highRange} (want 1002-1004), 1000 skipped=${skipped1000}, blocker kept=${blocker1001}, sentinels=${reservedHighRange}`);
  }
  rmSync(highRangeTmp, { recursive: true, force: true });

  // Range-vs-range: two concurrent --count 4 reservations must not overlap.
  // Terminates by construction: each restart strictly advances the base.
  let reserveRetries = 1;
  while (reserveRetries >= 0) {
    const concTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-conc-'));
    try {
      const spawnReserve = () => new Promise(resolve => {
        const child = spawn(NODE, [RESERVE, '--count', '4'], {
          env: { ...process.env, SCOPE_REPORTS_DIR: concTmp, SCOPE_TRACKER: join(concTmp, 'applications.md'), SCOPE_DB: scopeDbFor(concTmp) },
        });
        let stdout = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.on('close', () => resolve(stdout.trim()));
      });
      const [rangeX, rangeY] = await Promise.all([spawnReserve(), spawnReserve()]);
      const toNums = r => {
        const [s, e] = r.split('-').map(Number);
        return Array.from({ length: e - s + 1 }, (_, i) => s + i);
      };
      const overlap = toNums(rangeX).filter(n => toNums(rangeY).includes(n));
      if (rangeX && rangeY && overlap.length === 0) {
        pass(`concurrent --count 4 reservations are disjoint (${rangeX} vs ${rangeY})`);
      } else {
        throw new Error(`concurrent ranges overlap: ${rangeX} vs ${rangeY} share [${overlap}]`);
      }
      break;
    } catch (e) {
      if (reserveRetries > 0) {
        warn(`concurrent reservation test flaked (${e.message}). Retrying once...`);
        reserveRetries -= 1;
      } else {
        fail(`concurrent reservation test failed: ${e.message}`);
        break;
      }
    } finally {
      rmSync(concTmp, { recursive: true, force: true });
    }
  }

  // --release with a range deletes every sentinel in it.
  const reserveRunFail = (args, dir) => {
    try {
      execFileSync(NODE, [RESERVE, ...args], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, SCOPE_REPORTS_DIR: dir, SCOPE_TRACKER: join(dir, 'applications.md'), SCOPE_DB: scopeDbFor(dir) },
      });
      return null;
    } catch (err) {
      return err.status;
    }
  };
  const relTmp = mkdtempSync(join(tmpdir(), 'scope-reserve-release-'));
  reserveRun(['--count', '4'], relTmp); // reserves 001-004
  reserveRun(['--release', '001-004'], relTmp);
  const anyLeft = (await Promise.all([1, 2, 3, 4].map(n => reservationExists(relTmp, n)))).some(Boolean);
  if (!anyLeft) {
    pass('--release NNN-MMM deletes all sentinels in range');
  } else {
    fail('--release range left sentinels behind');
  }

  // Invalid inputs exit non-zero.
  const badCount = reserveRunFail(['--count', '0'], relTmp);
  const hugeCount = reserveRunFail(['--count', '999'], relTmp);
  const badRelease = reserveRunFail(['--release', '009-004'], relTmp);
  const hugeRelease = reserveRunFail(['--release', '1-9007199254740992'], relTmp);
  const wideRelease = reserveRunFail(['--release', '1-51'], relTmp);
  if (badCount === 1 && hugeCount === 1 && badRelease === 1
      && hugeRelease === 1 && wideRelease === 1) {
    pass('invalid counts and unsafe, inverted, or oversized release ranges exit 1');
  } else {
    fail(`validation exits: count0=${badCount}, count999=${hugeCount}, inverted=${badRelease}, unsafe=${hugeRelease}, wide=${wideRelease}`);
  }
  rmSync(relTmp, { recursive: true, force: true });
} catch (e) {
  fail(`reserve-report-num tests crashed: ${e.message}`);
}
