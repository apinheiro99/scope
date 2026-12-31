import type { DbDriver } from "./db/driver.ts";

export const PROVIDER_RETRY_CAPACITY_SCHEMA_VERSION = 78;

export interface ProviderRetryCapacity {
  provider: string;
  lastKnownGood: number;
  probeConcurrency: number;
  successStreak: number;
  lastProbeAt: string | null;
  lastThrottleAt: string | null;
  updatedAt: string;
}

interface Row {
  provider: string;
  last_known_good: number;
  probe_concurrency: number;
  success_streak: number;
  last_probe_at: string | null;
  last_throttle_at: string | null;
  updated_at: string;
}

const toCapacity = (r: Row): ProviderRetryCapacity => ({
  provider: r.provider,
  lastKnownGood: Number(r.last_known_good),
  probeConcurrency: Number(r.probe_concurrency),
  successStreak: Number(r.success_streak),
  lastProbeAt: r.last_probe_at,
  lastThrottleAt: r.last_throttle_at,
  updatedAt: r.updated_at,
});

const cap = (n: number): number => Math.max(1, Math.floor(n));

export async function ensureProviderRetryCapacitySchema(db: DbDriver): Promise<void> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS provider_retry_capacity (" +
    "provider TEXT PRIMARY KEY, " +
    "last_known_good BIGINT NOT NULL DEFAULT 1 CHECK (last_known_good >= 1), " +
    "probe_concurrency BIGINT NOT NULL DEFAULT 1 CHECK (probe_concurrency >= 1), " +
    "success_streak BIGINT NOT NULL DEFAULT 0 CHECK (success_streak >= 0), " +
    "last_probe_at TIMESTAMPTZ, last_throttle_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL, " +
    "CHECK (probe_concurrency >= last_known_good))"
  );
  await db.exec(
    "INSERT INTO db_migrations(version, name, applied_at) VALUES (?, 'provider_retry_adaptive_capacity', ?) ON CONFLICT(version) DO NOTHING",
    [PROVIDER_RETRY_CAPACITY_SCHEMA_VERSION, new Date().toISOString()],
  );
}

async function ensureRow(db: DbDriver, provider: string, poolLimit: number, now: string): Promise<void> {
  const max = cap(poolLimit);
  const firstProbe = Math.min(max, 2);
  await db.exec(
    "INSERT INTO provider_retry_capacity " +
    "(provider, last_known_good, probe_concurrency, success_streak, last_probe_at, last_throttle_at, updated_at) " +
    "VALUES (?, 1, ?, 0, ?, NULL, ?) ON CONFLICT(provider) DO NOTHING",
    [provider, firstProbe, firstProbe > 1 ? now : null, now],
  );
}

export async function readProviderRetryCapacity(
  db: DbDriver,
  provider: string,
  poolLimit: number,
  now: string = new Date().toISOString(),
): Promise<ProviderRetryCapacity> {
  await ensureRow(db, provider, poolLimit, now);
  const r = (await db.query<Row>("SELECT * FROM provider_retry_capacity WHERE provider = ?", [provider]))[0];
  if (!r) throw new Error("provider retry capacity missing after ensure: " + provider);
  const c = toCapacity(r);
  const max = cap(poolLimit);
  return { ...c, lastKnownGood: Math.min(c.lastKnownGood, max), probeConcurrency: Math.min(c.probeConcurrency, max) };
}

export async function recordProviderRetrySuccess(
  db: DbDriver,
  provider: string,
  attemptedConcurrency: number,
  poolLimit: number,
  now: string = new Date().toISOString(),
): Promise<ProviderRetryCapacity> {
  const max = cap(poolLimit);
  await ensureRow(db, provider, max, now);
  await db.transaction(async () => {
    const r = (await db.query<Row>("SELECT * FROM provider_retry_capacity WHERE provider = ? FOR UPDATE", [provider]))[0];
    if (!r) throw new Error("provider retry capacity missing: " + provider);
    let good = Number(r.last_known_good);
    let probe = Number(r.probe_concurrency);
    let streak = Number(r.success_streak) + 1;
    if (attemptedConcurrency === probe && probe > good) {
      good = Math.min(probe, max);
      probe = Math.min(max, good + 1);
      streak = 0;
    } else if (probe <= good && good < max) {
      probe = good + 1;
      streak = 0;
    }
    await db.exec(
      "UPDATE provider_retry_capacity SET last_known_good = ?, probe_concurrency = ?, success_streak = ?, last_probe_at = ?, updated_at = ? WHERE provider = ?",
      [good, probe, streak, probe > good ? now : r.last_probe_at, now, provider],
    );
  });
  return readProviderRetryCapacity(db, provider, max, now);
}

export async function recordProviderRetryThrottle(
  db: DbDriver,
  provider: string,
  attemptedConcurrency: number,
  poolLimit: number,
  now: string = new Date().toISOString(),
): Promise<ProviderRetryCapacity> {
  const max = cap(poolLimit);
  await ensureRow(db, provider, max, now);
  await db.transaction(async () => {
    const r = (await db.query<Row>("SELECT * FROM provider_retry_capacity WHERE provider = ? FOR UPDATE", [provider]))[0];
    if (!r) throw new Error("provider retry capacity missing: " + provider);
    const good = Math.min(Number(r.last_known_good), max);
    void attemptedConcurrency;
    await db.exec(
      "UPDATE provider_retry_capacity SET probe_concurrency = ?, success_streak = 0, last_throttle_at = ?, updated_at = ? WHERE provider = ?",
      [good, now, now, provider],
    );
  });
  return readProviderRetryCapacity(db, provider, max, now);
}
