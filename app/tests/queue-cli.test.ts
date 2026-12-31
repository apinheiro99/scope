// tests/queue-cli.test.ts — Taiga SCOPE Issue #260: queue.ts is the canonical agent-facing view of the posting
// queue (list, mark). Throw-away database selected with SCOPE_PIPELINE_DB; never the operational one.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT, NODE } from './helpers.mjs';
import { openDriver } from '../src/lib/pipeline-db-path.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-queue-cli-'));
const dbPath = join(dir, 'q.db');
// Recent on purpose: a posting older than the age limit is never created.
const postedAt = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
try {
  const db = await openDriver(dbPath);
  const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  const a = await enrichPosting(db, { origin: 'ats', url: 'https://x.example/1', provider: 'p', company: 'Acme', title: 'Eng', location: 'Remote', postedAt, snapshot });
  await enrichPosting(db, { origin: 'ats', url: 'https://x.example/2', provider: 'p', company: 'Beta', title: 'PM', snapshot });
  await db.close();

  const run = (...a: string[]) => execFileSync(NODE, [join(ROOT, 'src/queue/index.ts'), ...a], { cwd: ROOT, env: { ...process.env, SCOPE_PIPELINE_DB: dbPath }, encoding: 'utf8' });
  const rows = run('list', '--json');
  const parsed = JSON.parse(rows);
  check(parsed.length === 2 && parsed[0].url === 'https://x.example/1' && parsed[0].postedAt === postedAt && parsed[0].state === 'pending', 'list --json shows the pending postings, oldest first, with url, company, title, posted date');
  check(run('list', '--limit', '1').trim().split('\n').length === 1 && run('list').includes(`Acme | Eng | Remote | ${postedAt}`), 'list prints one line per posting and honours --limit');
  run('mark', 'https://x.example/2', 'processed');
  check(JSON.parse(run('list', '--state', 'pending', '--json')).length === 1 && JSON.parse(run('list', '--state', 'processed', '--json')).length === 1, 'mark by URL moves a posting out of pending');
  run('mark', String(a.postingId), 'expired');
  check(JSON.parse(run('list', '--state', 'expired', '--json'))[0].postingId === a.postingId, 'mark by posting id works');
  check(/^created: local:jds\/acme-pm.md/.test(run('add', 'local:jds/acme-pm.md', '--company', 'Acme', '--title', 'PM')) && /^duplicate:/.test(run('add', 'local:jds/acme-pm.md', '--company', 'Acme', '--title', 'PM')), 'add queues a hand-found posting once; a known URL is a duplicate');
  let code = 0;
  try { run('mark', '999', 'processed'); } catch (e) { code = (e as { status: number }).status; }
  check(code === 1, 'marking an unknown posting fails with exit 1');
  try { run('list', '--state', 'bogus'); code = 0; } catch (e) { code = (e as { status: number }).status; }
  check(code === 1, 'an invalid state fails with exit 1');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
