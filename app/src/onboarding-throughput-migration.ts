import type { DbDriver } from './db/driver.ts';
import { retireLegacyLaneTimingColumns } from './lane-strategy-catalog.ts';

export const ONBOARDING_POSTING_TIMING_SCHEMA_VERSION = 79;

/**
 * v79: lane_strategy_runtime keeps only Discovery fencing/health state.
 * Timing is already persisted on each posting (next_retry_at, next_liveness_check, recheck_next_at), so dropping these
 * columns loses no scheduling authority. Idempotent and safe on both pre-v79 and clean v79 databases.
 */
export async function ensurePostingOwnedTimingSchema(db: DbDriver, now: string = new Date().toISOString()): Promise<void> {
  await db.transaction(async (tx) => {
    await retireLegacyLaneTimingColumns(tx);
    await tx.query(`DELETE FROM runtime_settings WHERE key IN (
      'onboarding_board_sample_batch',
      'onboarding_canary_ladder',
      'retrieval_retry_backlog_reserve',
      'retrieval_retry_pace_down_percent',
      'retrieval_retry_pace_max_seconds',
      'retrieval_retry_pace_min_seconds',
      'retrieval_retry_pace_success_streak',
      'retrieval_retry_pace_up_factor',
      'retrieval_retry_provider_concurrency',
      'retrieval_retry_provider_overrides',
      'retrieval_retry_provider_spacing_seconds',
      'retrieval_retry_expired_action'
    )`);
    await tx.exec('DROP TABLE IF EXISTS retrieval_provider_cooldowns');
    await tx.exec("CREATE INDEX IF NOT EXISTS idx_posting_sources_first ON posting_sources(posting_id, id)");
    await tx.exec("CREATE INDEX IF NOT EXISTS idx_posting_facts_company_recent ON posting_facts(posting_id, extracted_at DESC, id DESC) WHERE company_name <> ''");
    await tx.exec("CREATE INDEX IF NOT EXISTS idx_liveness_events_verified ON liveness_events(posting_id, code) WHERE code IN ('retrieval_verified','revalidation_live')");
    await tx.exec(
      "INSERT INTO db_migrations(version, name, applied_at) VALUES (?, 'onboarding_posting_owned_timing', ?) ON CONFLICT(version) DO NOTHING",
      [ONBOARDING_POSTING_TIMING_SCHEMA_VERSION, now],
    );
  });
}
