// tests/onboarding-console-contract.test.ts — Taiga SCOPE Task #694 (Story #681): contract and performance proof of the data
// behind the Neon console. The three queues, the worker panels, the Strategy Catalog and the UI types must describe the same
// resolver/stage truth; a lane promotion reclassifies a whole cohort without any posting write; reading a large queue costs a
// bounded number of queries (no N+1 by posting) and keyset paging walks it without duplicates or gaps.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { revalidateCatalogLane } from '../src/lane-strategy-catalog.ts';
import { claimLane } from '../src/onboarding-claims.ts';
import { readQueue } from '../src/onboarding-queues.ts';
import { getPoolWorkers } from '../src/onboarding-pool-workers.ts';
import { readStrategyCatalog } from '../src/onboarding-support-panels.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-console-contract-'));
const NOW = '2026-10-14T12:00:00.000Z';
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
try {
  const db = new DbDriver(join(dir, 'c.db'));
  const ts = '2026-10-14T00:00:00.000Z';
  // Seed ~3000 pending postings directly: 2400 on two onboarded API lanes (known), 600 across 6 unknown lanes (discovery).
  const lanes: [string, number][] = [['boards.greenhouse.io', 1200], ['jobs.lever.co', 1200], ...Array.from({ length: 6 }, (_, i) => [`lane${i}.example.org`, 100] as [string, number])];
  await db.query("INSERT INTO companies (name, created_at) VALUES ('Acme', ?)", [ts]);
  const cid = (await db.query<{ id: number }>("SELECT id FROM companies WHERE name = 'Acme'"))[0].id;
  let n = 0;
  await db.query('BEGIN');
  for (const [host, count] of lanes) {
    for (let i = 0; i < count; i++) {
      n++;
      const p = await db.query<{ id: number }>(
        "INSERT INTO postings (title, company_id, queue_state, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?) RETURNING id", [`Role ${n}`, cid, ts, ts]);
      const board = host.includes('greenhouse') ? `b${i % 20}/` : '';
      await db.query(
        "INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, 'x', ?, ?, ?)",
        [p[0].id, `https://${host}/${board}job/${n}`, ts, ts]);
      await db.query(
        `INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, attempt_count, first_attempt_at, next_retry_at, created_at, updated_at)
         VALUES (?, ?, 'pending', 'http', 0, ?, ?, ?, ?)`, [p[0].id, host, ts, ts, ts, ts]);
    }
  }
  await db.query('COMMIT');
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await setOnboardingState(db, { provider: 'lever-api' }, 'onboarded', { reason: 'test' });

  console.log('\nperformance: bounded queries, keyset walk');
  let queries = 0;
  const real = db.query.bind(db);
  (db as unknown as { query: unknown }).query = (...a: Parameters<typeof real>) => { queries++; return real(...a); };
  const t0 = Date.now();
  const first = await readQueue(db, 'execution', NOW, { limit: 50 });
  const dt = Date.now() - t0;
  check(first.total === 2400 && first.rows.length === 50, `execution queue holds 2400 rows, page of 50 (${dt} ms)`);
  // Task #781: the first route of each unknown lane materializes it in the Catalog (8 lanes here, one-time, per lane and never per posting).
  check(queries < 80, `one page read costs a bounded number of queries, not one per posting (${queries})`);
  check(dt < 5000, 'a page of a 2400-row queue is served within the practical budget');
  const seen = new Set<number>();
  let cur: string | null = null;
  let pages = 0;
  do {
    const p = await readQueue(db, 'execution', NOW, { limit: 200, cursor: cur });
    for (const r of p.rows) seen.add(r.postingId);
    cur = p.nextCursor;
    pages++;
  } while (cur && pages < 100);
  check(seen.size === 2400 && pages === 12, `keyset walk covers every row once (${seen.size} rows in ${pages} pages)`);
  (db as unknown as { query: unknown }).query = real;

  console.log('\nqueues, workers, catalog and panels agree');
  const disc = await readQueue(db, 'discovery', NOW, { limit: 200 });
  const execution = await readQueue(db, 'execution', NOW, { limit: 200 });
  check(execution.rows.every((r) => r.identity.lane === 'greenhouse-api' || r.identity.lane === 'lever-api') && disc.rows.every((r) => r.identity.lane.startsWith('lane')), 'membership follows the resolver group per lane');
  check(execution.total + disc.total === 3000, 'every pending posting is in exactly one queue (3000 = execution + discovery)');
  check(execution.rows.every((r, i) => i === 0 || execution.rows[i - 1].queuedAt <= r.queuedAt), 'execution order is the shared pickOrder (oldest first)');
  const cat = await readStrategyCatalog(db, NOW);
  const gh = cat.rows.find((r) => r.lane === 'greenhouse-api' && r.board === null)!;
  check(execution.rows.find((r) => r.identity.lane === 'greenhouse-api')?.strategy?.label === gh.strategy.label, 'queue row Strategy label equals the Strategy Catalog row (one resolver)');
  check(gh.strategy.recipe === null && gh.strategy.read.method === 'builtin', 'Strategy and Recipe are distinct: a built-in read is not a recipe');
  await claimLane(db, 'greenhouse-api', 'w1', NOW, 3600);
  await claimLane(db, 'lane0.example.org', 'w2', NOW, 3600);
  const { setOnboardingWorkerMaxima } = await import('../src/onboarding-worker-policy.ts');
  await setOnboardingWorkerMaxima(db, { execution: 3, discovery: 4, heavy: 2, retry: 1 }, NOW);
  const wc = await getPoolWorkers(db, NOW);
  check(wc.classes.execution.max === 3 && wc.classes.discovery.max === 4 && wc.classes.heavy.max === 2 && wc.classes.retry.max === 1, 'workers expose the four independently configured class maxima');
  const w = await getPoolWorkers(db, NOW);
  check(w.execution.every((x) => x.progress === null || (x.progress.total > 0 && x.progress.done <= x.progress.total)) && w.discovery.every((x) => x.progress === null || x.progress.total > 0), 'progress is null or a real done/total (never fabricated)');
  check(cat.rows.find((r) => r.lane === 'lane0.example.org')?.group === 'discovery', 'the Strategy Catalog reports the resolver group of a lane');

  console.log('\npromotion moves the whole cohort, no posting write');
  const upd = async () => (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM postings WHERE updated_at <> ?", [ts]))[0].n;
  const before = await upd();
  await setOnboardingState(db, { provider: 'lane1.example.org' }, 'onboarded', { reason: 'test' });
  // lane1 has no Adapter/recipe: still Discovery. A compiled Adapter remains executable even if the historical Catalog lifecycle is revalidated.
  const discBefore = (await readQueue(db, 'discovery', NOW, { limit: 1 })).total;
  await revalidateCatalogLane(db, 'lever-api', { reason: 'test' });
  const executionAfterRevalidate = (await readQueue(db, 'execution', NOW, { limit: 1 })).total;
  const discAfterRevalidate = (await readQueue(db, 'discovery', NOW, { limit: 1 })).total;
  check(executionAfterRevalidate === 2400 && discAfterRevalidate === discBefore, 'revalidating catalog history never sends a compiled Adapter cohort back through Discovery');
  check((await upd()) === before, 'Adapter-first rerouting changes no posting row');

  console.log('\nUI types match the API payloads');
  const ui = readFileSync(join(WEB, 'lib', 'observability.ts'), 'utf8');
  const typeBlock = (name: string) => ui.slice(ui.indexOf(`export type ${name}`), ui.indexOf(`export type ${name}`) + 900);
  const rowKeys = Object.keys(execution.rows[0]);
  const declared = [...typeBlock('OnboardingQueueRow').matchAll(/\b([a-zA-Z]+)\??:/g)].map((m) => m[1]);
  check(['position', 'postingId', 'company', 'identity', 'role', 'queuedAt', 'ageSeconds', 'status', 'strategy', 'reason'].every((k) => declared.includes(k) && rowKeys.includes(k)), 'queue row fields used by the UI exist in the API payload');
  const workerView = await getPoolWorkers(db, NOW);
  check(['execution','discovery','heavy','retry'].every((k) => k in workerView.classes && typeBlock('OnboardingWorkersView').includes(k)), 'all four worker classes used by the UI exist in the API payload');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
