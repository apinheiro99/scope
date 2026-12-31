// tests/reconcile-pipeline.test.ts — Taiga SCOPE Story #254 / Task #258: reconcile-pipeline.ts marks batch-processed
// postings as `processed` in the posting queue (postings.queue_state). Throw-away database inside the repo tree
// (the script refuses --state/--pipeline paths outside it); the report is a synthetic one, removed at the end.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT, NODE } from './helpers.mjs';
import { deriveDbPath, openDriver } from '../src/lib/pipeline-db-path.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { listQueued } from '../src/posting-queue-store.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const reportNum = '900001';
const reportFile = join(ROOT, 'reports', `${reportNum}-fixture-2026-01-01.md`);
const dir = join(ROOT, `.tmp-reconcile-${process.pid}`);
mkdirSync(dir, { recursive: true });
writeFileSync(reportFile, '# Fixture report\n');
const previousPipelineDb = process.env.SCOPE_PIPELINE_DB;

try {
  const pipelineFile = join(dir, 'pipeline.md');
  const stateFile = join(dir, 'batch-state.tsv');
  process.env.SCOPE_PIPELINE_DB = pipelineFile;
  const db = await openDriver(deriveDbPath(pipelineFile));
  const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  for (const [url, title] of [['https://x.example/done', 'Done Role'], ['https://x.example/noreport', 'No Report Role'], ['https://x.example/untouched', 'Untouched Role']]) {
    await enrichPosting(db, { origin: 'ats', url, provider: 'greenhouse-api', company: 'Acme', title, snapshot });
  }
  await db.close();

  writeFileSync(stateFile, [
    'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries',
    `1\thttps://x.example/done\tcompleted\t-\t-\t${reportNum}\t4.0\t-\t0`,
    '2\thttps://x.example/noreport\tcompleted\t-\t-\t999999\t4.0\t-\t0',
    `3\thttps://x.example/failed\tfailed\t-\t-\t${reportNum}\t-\terr\t1`,
  ].join('\n') + '\n');

  const run = (...extra: string[]) => execFileSync(NODE, [join(ROOT, 'src/cli/reconcile-pipeline.ts'), '--state', stateFile, '--pipeline', pipelineFile, ...extra], { cwd: ROOT, encoding: 'utf8' });
  const states = async () => {
    const d = await openDriver(deriveDbPath(pipelineFile));
    try { return Object.fromEntries((await listQueued(d)).map((p) => [p.url, p.state])); } finally { await d.close(); }
  };

  run('--dry-run');
  const afterDryRun = await states();
  check(afterDryRun['https://x.example/done'] === 'pending', `dry-run changes nothing (state=${afterDryRun['https://x.example/done'] ?? 'missing'})`);
  run();
  const after = await states();
  check(after['https://x.example/done'] === 'processed', 'a completed batch offer with a report on disk is marked processed');
  check(after['https://x.example/noreport'] === 'pending', 'a completed offer whose report is missing stays pending (no work recorded without evidence)');
  check(after['https://x.example/untouched'] === 'pending', 'a posting the batch never saw stays pending');
  const again = run();
  check(/already in sync/.test(again) && JSON.stringify(await states()) === JSON.stringify(after), 'a re-run is a no-op (idempotent)');
} finally {
  if (typeof previousPipelineDb === 'undefined') delete process.env.SCOPE_PIPELINE_DB;
  else process.env.SCOPE_PIPELINE_DB = previousPipelineDb;
  rmSync(dir, { recursive: true, force: true });
  rmSync(reportFile, { force: true });
}
