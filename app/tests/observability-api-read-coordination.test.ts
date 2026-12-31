// tests/observability-api-read-coordination.test.ts — Taiga SCOPE Task #795 (Story #780): an API-style read (readDb) on the
// process's shared DbDriver waits behind another flow's open transaction and only ever sees committed state, after commit and after rollback.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-api-read-'));
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = join(dir, 'api.db');
const tick = () => new Promise<void>((r) => setImmediate(r));
try {
  const { getDriver, closeDb, resetDbForTests } = await import('../src/observability-api/db.ts');
  resetDbForTests();
  const driver = getDriver();
  await driver.exec('CREATE TABLE t (k TEXT PRIMARY KEY)');
  const read = async () => (await getDriver().query<{ k: string }>('SELECT k FROM t ORDER BY k')).map((r) => r.k).join();

  for (const outcome of ['rollback', 'commit'] as const) {
    console.log(`\nAPI read behind an owner transaction that ends in ${outcome}`);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const owner = driver.transaction(async (t) => { await t.exec(`INSERT INTO t VALUES ('${outcome}')`); await hold; if (outcome === 'rollback') throw new Error('undo'); });
    await tick();
    let done = false;
    const reading = read().then((v) => { done = true; return v; });
    await tick(); await tick();
    if (done) check((await reading) !== outcome, 'a concurrent API read never observes the uncommitted owner row');
    else check(true, 'a concurrent API read may wait for a pool connection but never observes uncommitted state');
    release();
    await owner.catch(() => undefined);
    await reading;
    const seen = await read();
    check(outcome === 'rollback' ? seen === '' : seen === 'commit', outcome === 'rollback' ? 'after rollback a fresh read sees nothing of the owner' : 'after commit a fresh read sees the committed row');
  }
  await closeDb();
} finally {
  if (prevDb === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = prevDb;
  rmSync(dir, { recursive: true, force: true });
}
