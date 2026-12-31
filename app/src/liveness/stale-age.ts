// Age rule (PO 2026-12-27): a posting older than the configured limit is expired, even if its source still lists it.
// Postings an application points at (by id or by link) are the user's and are never stale.
import type { DbDriver } from "../db/driver.ts";
import { RUNTIME_SETTING_SEEDS } from "../db/runtime-setting-seeds.ts";

const KEY = "stale_posting_max_age_days";

export async function readStaleMaxAgeDays(db: DbDriver): Promise<number> {
  const days = Number((await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [KEY]))[0]?.value);
  return Number.isFinite(days) && days > 0 ? days : Number(RUNTIME_SETTING_SEEDS[KEY]);
}

/** Live postings dated (posted_at, else created_at) before the age limit that no application refers to. */
export async function listStalePostingIds(db: DbDriver, maxAgeDays: number, now: Date = new Date()): Promise<number[]> {
  const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
  const rows = await db.query<{ id: number }>(
    `SELECT p.id AS id FROM postings p
      WHERE p.queue_state <> 'expired' AND COALESCE(p.posted_at, p.created_at) < ?
        AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.posting_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM posting_sources s JOIN applications a ON s.canonical_url IN (a.url, a.applylink)
                         WHERE s.posting_id = p.id)
      ORDER BY p.id`,
    [cutoff],
  );
  return rows.map((r) => Number(r.id));
}
