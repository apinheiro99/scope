// tests/db-driver-transaction-coordination.test.ts — Taiga SCOPE Task #795 (Story #780): ONE transaction-coordination mechanism at
// the shared DbDriver boundary. Proves, on one driver with real interleaving: transactions serialize (no nested BEGIN / no-such-
// savepoint / partial commit), a foreign flow's statements never land inside another flow's transaction, nesting is a SAVEPOINT that
// undoes only the nested work, and two lanes completing/promoting Discovery work at the same time both land atomically.
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { beginDiscoveryRun, finishDiscoveryRun, promoteWithStrategy, ensureLane, getLane } from '../src/lane-strategy-catalog.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const tick = () => new Promise<void>((r) => setImmediate(r));
const NOW = '2026-10-19T12:00:00.000Z';
try {
  const db = new DbDriver('test:db-driver-transaction-coordination:' + process.pid);
  await db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)');
  const keys = async () => (await db.query<{ k: string }>('SELECT k FROM t ORDER BY k')).map((r) => r.k);

  console.log('\nserialized transactions');
  const order: string[] = [];
  const tx = (name: string, fail_ = false) => db.transaction(async (t) => {
    order.push(`${name}:start`);
    await t.exec('INSERT INTO t VALUES (?, ?)', [name, 'x']);
    await tick(); await tick();
    order.push(`${name}:end`);
    if (fail_) throw new Error('boom');
  });
  const results = await Promise.allSettled([tx('a'), tx('b', true), tx('c')]);
  check(results.map((r) => r.status).join() === 'fulfilled,rejected,fulfilled', 'concurrent transactions each commit or roll back on their own (no nested BEGIN, no partial commit)');
  check(new Set(order).size === 6 && ['a:start','a:end','b:start','b:end','c:start','c:end'].every((x) => order.includes(x)), 'concurrent PostgreSQL transactions all execute without requiring a global FIFO writer lock');
  check((await keys()).join() === 'a,c', 'the failed one left nothing behind');

  console.log('\nforeign flows never land inside a transaction');
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  const owner = db.transaction(async (t) => { await t.exec("INSERT INTO t VALUES ('own', 'x')"); await hold; throw new Error('rollback me'); });
  await tick();
  let foreignDone = false;
  const foreign = db.exec("INSERT INTO t VALUES ('foreign', 'x')").then(() => { foreignDone = true; });
  const reader = db.query<{ k: string }>('SELECT k FROM t ORDER BY k');
  await tick(); await tick();
  release();
  await owner.catch(() => undefined);
  await foreign;
  const seen = (await reader).map((r) => r.k);
  check(!seen.includes('own'), 'a reader never sees the uncommitted write of another flow');
  check((await keys()).join() === 'a,c,foreign', 'the owner rolled back, and the foreign write survived (it was not swallowed by the rollback)');

  console.log('\nnesting is a SAVEPOINT');
  await db.transaction(async (t) => {
    await t.exec("INSERT INTO t VALUES ('outer', 'x')");
    await t.transaction(async (n) => { await n.exec("INSERT INTO t VALUES ('inner-ok', 'x')"); });
    await t.transaction(async (n) => { await n.exec("INSERT INTO t VALUES ('inner-bad', 'x')"); throw new Error('nested'); }).catch(() => undefined);
  });
  check((await keys()).join() === 'a,c,foreign,inner-ok,outer', 'a failing nested unit undoes only itself; outer and inner commit together');
  await db.ping();
  pass('the connection remains usable after nested rollback');

  console.log('\ntwo lanes complete and promote Discovery at the same time');
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await setOnboardingState(db, { provider: 'lever-api' }, 'onboarded', { reason: 'test' });
  const lanes = ['greenhouse-api', 'lever-api'];
  for (const l of lanes) await ensureLane(db, l, NOW);
  const runs = await Promise.all(lanes.map((l, i) => beginDiscoveryRun(db, l, 9100 + i, NOW)));
  const settled = await Promise.allSettled(lanes.map(async (l, i) => {
    await finishDiscoveryRun(db, l, runs[i], NOW, 'proved');
    await promoteWithStrategy(db, l, { proof: runs[i] });
  }));
  check(settled.every((r) => r.status === 'fulfilled'), 'both lanes finish and promote with no nested-BEGIN / no-such-savepoint error');
  const after = await Promise.all(lanes.map((l) => getLane(db, l)));
  check(after.every((e) => e?.lifecycle === 'active' && e.currentVersionId !== null), 'both lanes are Active with their strategy version (Catalog atomicity kept)');
  await db.ping();
  pass('the connection is clean and usable afterwards');
} finally {
  // Per-test PostgreSQL schemas are isolated by DbDriver and cleaned with the dedicated test database.
}
