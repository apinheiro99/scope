import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import {
  ensureProviderRetryCapacitySchema,
  readProviderRetryCapacity,
  recordProviderRetrySuccess,
  recordProviderRetryThrottle,
} from '../src/provider-retry-capacity.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-retry-capacity-'));
try {
  const db = new DbDriver(join(dir, 'capacity.db'));
  const t0 = '2026-12-01T20:00:00.000Z';
  await ensureProviderRetryCapacitySchema(db);

  let c = await readProviderRetryCapacity(db, 'facebook.com', 6, t0);
  check(c.lastKnownGood === 1 && c.probeConcurrency === 2, 'new provider starts from known-good 1 and probes exactly +1');

  c = await recordProviderRetrySuccess(db, 'facebook.com', 2, 6, '2026-12-01T20:01:00.000Z');
  check(c.lastKnownGood === 2 && c.probeConcurrency === 3, 'clean probe 2 promotes good=2 and probes 3');

  c = await recordProviderRetrySuccess(db, 'facebook.com', 3, 6, '2026-12-01T20:02:00.000Z');
  check(c.lastKnownGood === 3 && c.probeConcurrency === 4, 'clean probe increases one step at a time');

  c = await recordProviderRetryThrottle(db, 'facebook.com', 4, 6, '2026-12-01T20:03:00.000Z');
  check(c.lastKnownGood === 3 && c.probeConcurrency === 3, '429 at probe 4 rolls back to last-known-good 3');

  c = await recordProviderRetrySuccess(db, 'facebook.com', 4, 6, '2026-12-01T20:04:00.000Z');
  check(c.lastKnownGood === 3 && c.probeConcurrency === 4, 'stale success after throttle cannot promote the rejected probe; it only reopens +1 probing');

  const capped = await readProviderRetryCapacity(db, 'facebook.com', 2, t0);
  check(capped.lastKnownGood <= 2 && capped.probeConcurrency <= 2, 'effective capacity is capped by global worker capacity');

  const m1 = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM db_migrations WHERE version = 78");
  check(m1[0].n === 1, 'schema upgrade is registered as v78');
  await ensureProviderRetryCapacitySchema(db);
  const m2 = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM db_migrations WHERE version = 78");
  check(m2[0].n === 1, 'schema ensure is idempotent');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
