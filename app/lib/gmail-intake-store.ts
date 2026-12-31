// lib/gmail-intake-store.ts — canonical DB model for the Gmail intake scheduler's
// processed-message checkpoint and learned senders (ADR-0009). Production uses
// PostgreSQL through DbDriver; tests may supply an explicit throw-away DbDriver.
//
// Mirrors src/gmail-intake.ts's own shapes exactly (Checkpoint, LearnedSenders):
//   Checkpoint            = { processed_message_ids: string[], last_run_iso: string|null }
//   LearnedSenders        = Record<domain, { count_seen, count_imported, first_seen, last_seen }>

import type { ClockPort } from './runtime-settings-store.ts';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { systemClock } from './clock-port.mjs';

export interface Checkpoint {
  processed_message_ids: string[];
  last_run_iso: string | null;
}
export interface LearnedSender {
  count_seen: number;
  count_imported: number;
  first_seen: string;
  last_seen: string;
}
export type LearnedSenders = Record<string, LearnedSender>;

// The checkpoint's last_run_iso lives in runtime_settings (migration v18
// folded the former gmail_intake_meta table there).
const LAST_RUN_KEY = 'gmail_intake.last_run_iso';

import type { DbDriver } from '../src/db/driver.ts';

export async function loadCheckpointAsync(driver: DbDriver): Promise<Checkpoint> {
  const [ids, last] = await Promise.all([
    driver.query<{ message_id: string }>('SELECT message_id FROM gmail_intake_processed_messages ORDER BY processed_at ASC, message_id ASC'),
    driver.query<{ value: string }>('SELECT value FROM runtime_settings WHERE key = ?', [LAST_RUN_KEY]),
  ]);
  return { processed_message_ids: ids.map((r) => r.message_id), last_run_iso: last[0]?.value ?? null };
}

export async function saveCheckpointAsync(driver: DbDriver, checkpoint: Checkpoint, clock: ClockPort = systemClock): Promise<void> {
  const now = clock.nowIso();
  await driver.transaction(async (tx) => {
    await tx.exec('DELETE FROM gmail_intake_processed_messages');
    const ids = checkpoint.processed_message_ids ?? [];
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const chunk = ids.slice(offset, offset + 1000);
      if (chunk.length === 0) continue;
      const values = chunk.map(() => '(?, ?)').join(',');
      const params = chunk.flatMap((id) => [id, now]);
      await tx.exec(`INSERT INTO gmail_intake_processed_messages (message_id, processed_at) VALUES ${values}`, params);
    }
    if (checkpoint.last_run_iso != null) {
      await tx.exec(
        `INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [LAST_RUN_KEY, checkpoint.last_run_iso, now],
      );
    }
  });
}

export async function markMessageProcessedAsync(driver: DbDriver, messageId: string, clock: ClockPort = systemClock): Promise<void> {
  await driver.exec(
    'INSERT INTO gmail_intake_processed_messages (message_id, processed_at) VALUES (?, ?) ON CONFLICT DO NOTHING',
    [messageId, clock.nowIso()],
  );
}

export async function loadLearnedSendersAsync(driver: DbDriver): Promise<LearnedSenders> {
  const rows = await driver.query<LearnedSender & { domain: string }>('SELECT * FROM gmail_intake_learned_senders ORDER BY domain ASC');
  return Object.fromEntries(rows.map((r) => [r.domain, {
    count_seen: Number(r.count_seen), count_imported: Number(r.count_imported), first_seen: r.first_seen, last_seen: r.last_seen,
  }]));
}

export async function saveLearnedSendersAsync(driver: DbDriver, data: LearnedSenders | null | undefined): Promise<void> {
  await driver.transaction(async (tx) => {
    await tx.exec('DELETE FROM gmail_intake_learned_senders');
    const entries = Object.entries(data ?? {});
    if (entries.length === 0) return;
    const values = entries.map(() => '(?, ?, ?, ?, ?)').join(',');
    const params = entries.flatMap(([domain, entry]) => [domain, entry.count_seen, entry.count_imported, entry.first_seen, entry.last_seen]);
    await tx.exec(
      `INSERT INTO gmail_intake_learned_senders (domain, count_seen, count_imported, first_seen, last_seen) VALUES ${values}`,
      params,
    );
  });
}
