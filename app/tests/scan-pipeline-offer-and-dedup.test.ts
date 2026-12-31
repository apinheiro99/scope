// tests/scan-pipeline-offer-and-dedup.test.ts — scan.ts fresh-install posting queue db,
// shared pipeline lock and URL dedup normalization.
//
// Moved from the inline "9. Local parser contract" section of test-all.mjs
// (Taiga SCOPE Story #55 / Task #58).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, rmSync, fileExists, ROOT } from './helpers.mjs';

/** Read a repo-relative text file as UTF-8 (follows a one-line `../x` pointer file). */
function readFile(path: string): string {
  const fullPath = join(ROOT, path);
  let content = readFileSync(fullPath, 'utf-8');
  if (content.trim().startsWith('..') && content.trim().split('\n').length === 1) {
    const target = join(dirname(fullPath), content.trim());
    if (existsSync(target)) content = readFileSync(target, 'utf-8');
  }
  return content;
}

console.log('\nScan posting queue, shared lock and URL dedup');

try {
  // The queue lives in PostgreSQL test database (postings.queue_state, Story #254) — appendToPipeline creates and
  // migrates the db itself on a fresh install, no file needed.
  const { appendToPipeline } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);
  const { openDriver } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'pipeline-db-path.ts')).href);
  const { listQueued } = await import(pathToFileURL(join(ROOT, 'src', 'posting-queue-store.ts')).href);
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'scope-missing-pipeline-'));
  const originalCwd = process.cwd();
  const priorPipelineDb = process.env.SCOPE_PIPELINE_DB;
  try {
    mkdirSync(join(fixtureRoot, 'data'), { recursive: true });
    process.chdir(fixtureRoot);
    // The runner's hermetic env pins the pipeline DB; this scenario's own temp DB is the fixture's, so point it there explicitly.
    process.env.SCOPE_PIPELINE_DB = join(fixtureRoot, 'data', 'scope-test');
    await appendToPipeline([{ url: 'https://jobs.example.com/1', company: 'Acme', title: 'Engineer' }]);
    const db = await openDriver(join(fixtureRoot, 'data', 'scope-test'));
    const queued = await listQueued(db, 'pending');
    await db.close();
    if (queued.length === 1 && queued[0].url === 'https://jobs.example.com/1' && queued[0].company === 'Acme' && queued[0].title === 'Engineer') {
      pass('scan.ts creates the posting db before appending offers on fresh installs (#1252)');
    } else {
      fail(`scan.ts fresh-install queue contents wrong: ${JSON.stringify(queued)}`);
    }
  } finally {
    process.chdir(originalCwd);
    if (priorPipelineDb === undefined) delete process.env.SCOPE_PIPELINE_DB; else process.env.SCOPE_PIPELINE_DB = priorPipelineDb;
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
} catch (err: any) {
  fail(`scan.ts fresh-install queue test crashed: ${err.message}`);
}

try {
  const { appendToPipeline } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);
  const { acquirePipelineLock, LockTimeoutError } = await import(pathToFileURL(join(ROOT, 'src/pipeline/lock.mjs')).href);
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'scope-pipeline-lock-'));
  const originalCwd = process.cwd();
  let prevTimeout;
  let prevRetry;
  try {
    mkdirSync(join(fixtureRoot, 'data'), { recursive: true });
    process.chdir(fixtureRoot);
    const pipelinePath = join(fixtureRoot, 'data', 'pipeline.md');
    // Hold the exact lock appendToPipeline() takes, then confirm it genuinely
    // blocks on it (times out) rather than racing straight through to its
    // read-modify-write. The env overrides keep this assertion in the
    // milliseconds range instead of waiting out the module's real default.
    prevTimeout = process.env.SCOPE_PIPELINE_LOCK_TIMEOUT_MS;
    prevRetry = process.env.SCOPE_PIPELINE_LOCK_RETRY_MS;
    process.env.SCOPE_PIPELINE_LOCK_TIMEOUT_MS = '200';
    process.env.SCOPE_PIPELINE_LOCK_RETRY_MS = '20';
    const held = await acquirePipelineLock(pipelinePath);
    try {
      await appendToPipeline([{ url: 'https://jobs.example.com/1', company: 'Acme', title: 'Engineer' }]);
      fail('appendToPipeline() proceeded while another holder had the pipeline lock — no shared exclusion');
    } catch (e: any) {
      if (e instanceof LockTimeoutError) pass('appendToPipeline() shares pipeline-lock.mjs — correctly blocked on a lock held elsewhere (LockTimeoutError)');
      else fail(`appendToPipeline() lock sharing: expected LockTimeoutError, got: ${e?.constructor?.name}: ${e?.message}`);
    } finally {
      held.release();
    }
  } finally {
    if (prevTimeout === undefined) delete process.env.SCOPE_PIPELINE_LOCK_TIMEOUT_MS;
    else process.env.SCOPE_PIPELINE_LOCK_TIMEOUT_MS = prevTimeout;
    if (prevRetry === undefined) delete process.env.SCOPE_PIPELINE_LOCK_RETRY_MS;
    else process.env.SCOPE_PIPELINE_LOCK_RETRY_MS = prevRetry;
    process.chdir(originalCwd);
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
} catch (err: any) {
  fail(`pipeline-lock.mjs sharing test crashed: ${err.message}`);
}

// URL dedup normalization (#2065): a cosmetic query-suffix variant of an
// already-processed URL (locale/tracking params, trailing slash, case) must
// still dedup against the bare form, while an identity-bearing param (e.g.
// Greenhouse's gh_jid) must NOT be stripped.
const priorTz = process.env.TZ;
const systemTime = await import(pathToFileURL(join(ROOT, 'src', 'system-time.ts')).href);
try {
  // Pin the process zone so the operational day is deterministic (server/container clock, Story #878).
  process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)
  const { normalizeUrlForDedup } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);

  const bare = 'https://acme.jobs.personio.com/job/2670127';
  const withLang = `${bare}?language=en`;
  const withTrailingSlash = `${bare}/`;
  const withUtm = `${bare}?utm_source=newsletter`;
  const ghJid = 'https://boards.greenhouse.io/acme/jobs/123?gh_jid=123';
  const malformed = 'not a url';

  if (
    normalizeUrlForDedup(withLang) === normalizeUrlForDedup(bare) &&
    normalizeUrlForDedup(withTrailingSlash) === normalizeUrlForDedup(bare) &&
    normalizeUrlForDedup(withUtm) === normalizeUrlForDedup(bare) &&
    normalizeUrlForDedup(ghJid).includes('gh_jid=123') &&
    normalizeUrlForDedup(malformed) === malformed
  ) {
    pass('scan.ts normalizeUrlForDedup strips cosmetic params/trailing slash but preserves identity params and malformed input (#2065)');
  } else {
    fail(`scan.ts normalizeUrlForDedup wrong: withLang=${normalizeUrlForDedup(withLang)} withTrailingSlash=${normalizeUrlForDedup(withTrailingSlash)} withUtm=${normalizeUrlForDedup(withUtm)} ghJid=${normalizeUrlForDedup(ghJid)} malformed=${normalizeUrlForDedup(malformed)}`);
  }

  // Path casing: scan.ts and scan-ats-full.ts can reach the identical Workday
  // posting via different path casing (curated portals.yml entry vs. reverse-ATS
  // dataset). A case-sensitive key files them as two roles and pipeline.md gets
  // a duplicate, so the path is lowercased.
  const wdMixed = 'https://Kyndryl.wd5.myworkdayjobs.com/KyndrylProfessionalCareers/job/Network-Engineer_R-64949';
  const wdLower = 'https://kyndryl.wd5.myworkdayjobs.com/kyndrylprofessionalcareers/job/network-engineer_r-64949';
  if (normalizeUrlForDedup(wdMixed) === normalizeUrlForDedup(wdLower)) {
    pass('normalizeUrlForDedup collapses a case-only path difference (same posting via two scanners)');
  } else {
    fail(`normalizeUrlForDedup left a case-only duplicate: ${normalizeUrlForDedup(wdMixed)} vs ${normalizeUrlForDedup(wdLower)}`);
  }

  // ...but query values stay case-sensitive: they can be identity-bearing.
  if (normalizeUrlForDedup('https://boards.greenhouse.io/acme/jobs/9?gh_jid=AbC').includes('gh_jid=AbC')) {
    pass('normalizeUrlForDedup preserves query-value casing (identity-bearing params)');
  } else {
    fail('normalizeUrlForDedup must not lowercase query values — gh_jid is identity-bearing');
  }

  const fixtureRoot = mkdtempSync(join(tmpdir(), 'scope-seen-urls-'));
  const originalCwd = process.cwd();
  const priorPipelineDb = process.env.SCOPE_PIPELINE_DB;
  const priorHistoryDb = process.env.SCOPE_SCAN_HISTORY_DB;
  try {
    mkdirSync(join(fixtureRoot, 'data'), { recursive: true });
    process.env.SCOPE_PIPELINE_DB = join(fixtureRoot, 'data', 'scope-test');
    process.env.SCOPE_SCAN_HISTORY_DB = join(fixtureRoot, 'data', 'scope-test');
    writeFileSync(
      join(fixtureRoot, 'data', 'scan-history.tsv'),
      `url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\n${withLang}\t2026-07-06\tpersonio-feed\tPM\tAcme\tadded\tRemote\n`,
      'utf-8',
    );
    process.chdir(fixtureRoot);
    const { loadSeenUrls } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);
    const { seen } = await loadSeenUrls();
    if (seen.has(normalizeUrlForDedup(bare)) && seen.has(normalizeUrlForDedup(withLang))) {
      pass('scan.ts loadSeenUrls dedups a history row against a cosmetic query-suffix variant (#2065)');
    } else {
      fail(`scan.ts loadSeenUrls did not dedup query-suffix variant: has(bare)=${seen.has(normalizeUrlForDedup(bare))} has(withLang)=${seen.has(normalizeUrlForDedup(withLang))}`);
    }

    // Same dedupUrl-once pattern the main-loop and runSeedScan/scan-ats-full
    // loops use: a job re-fetched under either URL variant of an already-seen
    // history row must be counted as a dupe (never re-added to seenUrls).
    let dupeCount = 0;
    let newCount = 0;
    for (const jobUrl of [bare, withLang, withTrailingSlash]) {
      const dedupUrl = normalizeUrlForDedup(jobUrl);
      if (seen.has(dedupUrl)) {
        dupeCount++;
      } else {
        seen.add(dedupUrl);
        newCount++;
      }
    }
    if (dupeCount === 3 && newCount === 0) {
      pass('scan.ts main-loop dedup pattern treats every cosmetic URL variant of a seen row as a duplicate, never re-adds (#2065)');
    } else {
      fail(`scan.ts main-loop dedup pattern wrong: dupeCount=${dupeCount} newCount=${newCount} (expected 3/0)`);
    }
  } finally {
    if (priorPipelineDb === undefined) delete process.env.SCOPE_PIPELINE_DB; else process.env.SCOPE_PIPELINE_DB = priorPipelineDb;
    if (priorHistoryDb === undefined) delete process.env.SCOPE_SCAN_HISTORY_DB; else process.env.SCOPE_SCAN_HISTORY_DB = priorHistoryDb;
    process.chdir(originalCwd);
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
} catch (err: any) {
  fail(`scan.ts normalizeUrlForDedup test crashed: ${err.message}`);
} finally {
  if (priorTz === undefined) delete process.env.TZ; else process.env.TZ = priorTz;
}
