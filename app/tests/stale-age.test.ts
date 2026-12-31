// tests/stale-age.test.ts — the age rule: old pending postings are stale, applied-to and recent ones are not.
import { pass, fail } from './helpers.mjs';
import { createHermeticDb } from './support/hermetic-db.ts';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { listStalePostingIds, readStaleMaxAgeDays } from '../src/liveness/stale-age.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const hermetic = createHermeticDb({ prefix: 'scope-stale-' });
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = new Date('2026-12-27T00:00:00.000Z');
const OLD = '2026-09-01T00:00:00.000Z', RECENT = '2026-12-20T00:00:00.000Z';
try {
  const db = new DbDriver(hermetic.path);
  const mk = async (n: number, postedAt: string | null, createdAt = OLD) => {
    const r = await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap });
    await db.exec("UPDATE postings SET posted_at = ?, created_at = ?, queue_state = 'pending' WHERE id = ?", [postedAt, createdAt, r.postingId]);
    return Number(r.postingId);
  };
  const old = await mk(1, OLD);
  const undated = await mk(2, null);
  await mk(3, RECENT);
  await mk(4, null, RECENT);
  const applied = await mk(5, OLD);
  const linked = await mk(6, OLD);
  const app = "INSERT INTO applications(id,pos,date,company,role,status,url,posting_id) VALUES(?,?,'2026-09-01','Acme','Role','Applied',?,?)";
  await db.exec(app, [1, 1, null, applied]);
  await db.exec(app, [2, 2, 'https://jobs.example.org/6', null]);

  check((await readStaleMaxAgeDays(db)) === 60, 'the age limit is seeded at 60 days');
  const ids = await listStalePostingIds(db, 60, NOW);
  check(JSON.stringify(ids) === JSON.stringify([old, undated]), 'only old postings without an application are stale');
  check(!ids.includes(linked), 'an application matched by link protects the posting');
  await db.close();
} finally {
  await hermetic.dispose();
}
