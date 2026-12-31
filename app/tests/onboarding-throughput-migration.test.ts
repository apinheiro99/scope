import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbDriver } from '../src/db/driver.ts';
import { ensurePostingOwnedTimingSchema, ONBOARDING_POSTING_TIMING_SCHEMA_VERSION } from '../src/onboarding-throughput-migration.ts';
import { pass, fail, rmSync } from './helpers.mjs';
const check = (ok: boolean, what: string) => ok ? pass(what) : fail(what);
const retired = ['interval_seconds','success_streak','throttle_count','last_success_at','last_throttle_at','last_retry_after_seconds','next_eligible_at','next_slot_at'];
const retiredSettings = ['onboarding_board_sample_batch','onboarding_canary_ladder','retrieval_retry_backlog_reserve','retrieval_retry_pace_down_percent','retrieval_retry_pace_max_seconds','retrieval_retry_pace_min_seconds','retrieval_retry_pace_success_streak','retrieval_retry_pace_up_factor','retrieval_retry_provider_concurrency','retrieval_retry_provider_overrides','retrieval_retry_provider_spacing_seconds'];

const dir = mkdtempSync(join(tmpdir(), 'scope-throughput-migration-'));
try {
  const db = new DbDriver(join(dir, 'm.db'));
  // Simulate an existing pre-v79 database without relying on the fresh baseline to carry legacy columns.
  for (const c of retired) await db.exec(`ALTER TABLE lane_strategy_runtime ADD COLUMN IF NOT EXISTS ${c} TEXT`);
  await db.exec("INSERT INTO lane_strategy_catalog (lane,lifecycle,reason,lifecycle_changed_at,created_at,updated_at) VALUES ('legacy.example.org','discovery','test',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)");
  await db.exec("INSERT INTO lane_strategy_runtime (lane,current_run_id,run_epoch,updated_at,failure_streak) VALUES ('legacy.example.org',123,7,CURRENT_TIMESTAMP,2)");
  for (const key of retiredSettings) await db.query("INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key,'legacy']);
  await ensurePostingOwnedTimingSchema(db, '2026-12-02T00:15:00.000Z');
  await ensurePostingOwnedTimingSchema(db, '2026-12-02T00:16:00.000Z');
  const cols = new Set((await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map((r) => r.column_name));
  check(retired.every((c) => !cols.has(c)), 'v79 removes every retired lane-wide pacing column idempotently');
  const staleSettings = await db.query<{ key: string }>(`SELECT key FROM runtime_settings WHERE key IN (${retiredSettings.map(() => '?').join(',')})`, retiredSettings);
  check(staleSettings.length === 0, 'v79 removes obsolete canary/pacing/provider-spacing settings instead of leaving dead knobs');
  const row = (await db.query<{ current_run_id: number; run_epoch: number; failure_streak: number }>("SELECT current_run_id,run_epoch,failure_streak FROM lane_strategy_runtime WHERE lane='legacy.example.org'"))[0];
  check(Number(row.current_run_id) === 123 && Number(row.run_epoch) === 7 && Number(row.failure_streak) === 2, 'v79 preserves Discovery fence/epoch and strategy health state');
  const mig = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM db_migrations WHERE version=?',[ONBOARDING_POSTING_TIMING_SCHEMA_VERSION]))[0].n);
  check(mig === 1, 'v79 records exactly one migration row across repeated runs');
  await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
