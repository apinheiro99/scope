// tests/requeue-description-reextract.test.ts — Taiga SCOPE Task #865 / Issue #861. The operational CLI selects a posting only when its
// CURRENT (latest) fact is a retrieval-worker row whose description is raw page chrome. Temp DB only; the CLI runs as a child process.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { resolveRetry } from '../src/retrieval-retry-store.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-requeue-desc-'));
const dbPath = join(dir, 'scope-test');
const RET = 'application/vnd.scope.retrieval+json';
const BAD = 'Acme\n\nSkip to main content\n\nSign in\n\nJoin now\n\nSenior Engineer';
const CLEAN = 'We build payments. Users can sign in with SSO and teammates join now to ship. '.repeat(5);
const NOW = '2026-10-24T12:00:00.000Z';

const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['scripts/requeue-description-reextract.ts', '--db', dbPath, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, out: JSON.parse(r.stdout.trim().split('\n').pop() || '{}') };
};

try {
  const db = new DbDriver(dbPath);
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  let n = 0;
  // Posting with a retrieval snapshot and a list of facts, oldest first: [description, method, contentType].
  const posting = async (facts: [string, string, string][]) => {
    n++;
    const r = await enrichPosting(db, { origin: 'email', url: `https://jobs.example.org/r${n}`, provider: 'gmail:JobLeads', company: 'Acme', title: `Role ${n}`,
      snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' } });
    await resolveRetry(db, r.postingId!);
    const src = (await db.query<{ id: number }>('SELECT id FROM posting_sources WHERE posting_id = ?', [r.postingId]))[0].id;
    for (const [description, method, ct] of facts) {
      await db.exec('INSERT INTO posting_snapshots (posting_source_id, content_type, source_method, capture_status, captured_at) VALUES (?, ?, ?, ?, ?)', [src, ct, 'retrieval', 'success', NOW]);
      const sid = (await db.query<{ id: number }>('SELECT MAX(id) AS id FROM posting_snapshots'))[0].id;
      await db.exec('INSERT INTO posting_facts (posting_id, snapshot_id, description, extraction_method, extracted_at) VALUES (?, ?, ?, ?, ?)', [r.postingId, sid, description, method, NOW]);
    }
    return r.postingId!;
  };
  const currentBad = await posting([[BAD, 'heuristic', RET]]);
  const currentSkipOnly = await posting([['Careers\n  Skip to main content  \nOpen roles', 'heuristic', RET]]);
  const supersededBad = await posting([[BAD, 'heuristic', RET], [CLEAN, 'heuristic', RET]]);
  const cleanLower = await posting([[CLEAN, 'heuristic', RET]]);
  const proseSignIn = await posting([['You must sign in first. Sign in to apply is not required. ' + CLEAN, 'heuristic', RET]]);
  const otherType = await posting([[BAD, 'heuristic', 'text/plain']]);
  const otherMethod = await posting([[BAD, 'verbatim', RET]]);
  const badThenLlm = await posting([[BAD, 'heuristic', RET], [CLEAN, 'llm', 'text/plain']]);
  const snapshot = async () => JSON.stringify([await db.query('SELECT * FROM posting_facts ORDER BY id'), await db.query('SELECT id, posting_id, status FROM retrieval_retries ORDER BY id')]);
  const before = await snapshot();
  await db.close();

  console.log('\nDry run (default) selects only current bad rows');
  const dry = run();
  check(dry.code === 0 && dry.out.dryRun === true, 'dry run is the default', dry);
  check(JSON.stringify(dry.out.ids) === JSON.stringify([currentBad, currentSkipOnly]), 'selected = current exact chrome only (bad + padded "Skip to main content" line)', dry.out);
  const chk = new DbDriver(dbPath);
  const unchanged = async () => (await (async () => JSON.stringify([await chk.query('SELECT * FROM posting_facts ORDER BY id'), await chk.query('SELECT id, posting_id, status FROM retrieval_retries ORDER BY id')]))()) === before;
  check(await unchanged(), 'dry run writes nothing (facts and retry rows identical)');
  check(![supersededBad, cleanLower, proseSignIn, otherType, otherMethod, badThenLlm].some((id) => dry.out.ids.includes(id)),
    'excluded: superseded bad history, lower-case "sign in"/"join now" prose, non-retrieval snapshot, non-heuristic method, bad row superseded by a later non-retrieval fact');

  console.log('\n--apply registers retries through registerRetry, idempotently');
  const a1 = run('--apply');
  check(a1.out.queued === 2 && a1.out.alreadyQueued === 0 && a1.out.dryRun === false, 'first apply queues the 2 current bad rows', a1.out);
  const rows1 = await chk.query<{ posting_id: number; failure_class: string; reason: string }>('SELECT posting_id, failure_class, reason FROM retrieval_retries WHERE reason = ? ORDER BY posting_id', ['description_reextract']);
  check(rows1.length === 2 && rows1.every((r) => r.failure_class === 'reprocess'), 'two reprocess/description_reextract retry rows exist', rows1);
  const a2 = run('--apply');
  const rows2 = await chk.query('SELECT id FROM retrieval_retries WHERE reason = ?', ['description_reextract']);
  check(a2.out.queued === 0 && a2.out.alreadyQueued === 2 && rows2.length === 2, 'second apply is idempotent (alreadyQueued, no duplicate rows)', a2.out);
  const factsAfter = JSON.stringify(await chk.query('SELECT * FROM posting_facts ORDER BY id'));
  check(factsAfter === JSON.stringify(JSON.parse(before)[0]), 'posting facts and history untouched by apply');
  await chk.close();
} catch (e) {
  fail(`unexpected error: ${(e as Error).stack ?? e}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
