// Canonical owner of persisted onboarding work claims.
import type { DbDriver } from "./db/driver.ts";
import { ONBOARDING_WORKER_CLASSES } from "./onboarding-worker-policy.ts";

export const DEFAULT_CLAIM_TTL_SECONDS = 1800;
export interface ClaimPolicy { claimTtlSeconds: number }
export interface LaneClaim { provider: string; workerId: string; claimedAt: string; expiresAt: string; stale: boolean }

export async function readClaimPolicy(db: DbDriver): Promise<ClaimPolicy> {
  const rows = await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key='onboarding_claim_ttl_seconds'");
  const n = Number(rows[0]?.value);
  return { claimTtlSeconds: Number.isInteger(n) && n > 0 ? Math.min(n, 86_400) : DEFAULT_CLAIM_TTL_SECONDS };
}

export async function claimLane(db: DbDriver, provider: string, workerId: string, nowIso: string, ttlSeconds: number, admission?: { sql: string; params: (string | number)[] }): Promise<boolean> {
  const expires = new Date(Date.parse(nowIso) + ttlSeconds * 1000).toISOString();
  const rows = await db.query<{ provider: string }>(
    `INSERT INTO onboarding_lane_claims (provider, worker_id, claimed_at, expires_at)
     SELECT ?, ?, ?, ? WHERE ${admission ? admission.sql : "TRUE"}
     ON CONFLICT(provider) DO UPDATE SET worker_id = excluded.worker_id, claimed_at = excluded.claimed_at, expires_at = excluded.expires_at
       WHERE onboarding_lane_claims.expires_at <= excluded.claimed_at
     RETURNING provider`,
    [provider, workerId, nowIso, expires, ...(admission ? admission.params : [])],
  );
  return rows.length === 1;
}

export async function revokeLaneClaims(db: DbDriver, provider: string): Promise<void> {
  await db.query("DELETE FROM onboarding_lane_claims WHERE provider = ?", [provider]);
}

export async function releaseLane(db: DbDriver, provider: string, workerId: string): Promise<void> {
  await db.query("DELETE FROM onboarding_lane_claims WHERE provider = ? AND worker_id = ?", [provider, workerId]);
}

export async function releaseOrphanClaims(db: DbDriver, ownerPrefix: string): Promise<string[]> {
  const rows = await db.query<{ provider: string }>(
    "DELETE FROM onboarding_lane_claims WHERE substr(worker_id, 1, length(?)) != ? RETURNING provider", [ownerPrefix, ownerPrefix]);
  return rows.map((r) => r.provider);
}

export async function releaseOwnClaims(db: DbDriver, workerPrefix: string): Promise<string[]> {
  const patterns = ONBOARDING_WORKER_CLASSES.map((kind) => `${workerPrefix}-${kind}-w%`);
  const rows = await db.query<{ provider: string }>(
    `DELETE FROM onboarding_lane_claims WHERE ${patterns.map(() => "worker_id LIKE ?").join(" OR ")} RETURNING provider`, patterns,
  );
  return rows.map((r) => r.provider);
}

export async function listClaims(db: DbDriver, nowIso: string): Promise<LaneClaim[]> {
  const rows = await db.query<{ provider: string; worker_id: string; claimed_at: string; expires_at: string }>(
    "SELECT provider, worker_id, claimed_at, expires_at FROM onboarding_lane_claims ORDER BY provider");
  return rows.map((r) => ({ provider: r.provider, workerId: r.worker_id, claimedAt: r.claimed_at, expiresAt: r.expires_at, stale: r.expires_at <= nowIso }));
}

export async function listLiveClaims(db: DbDriver, nowIso: string): Promise<LaneClaim[]> {
  return (await listClaims(db, nowIso)).filter((c) => !c.stale);
}
