// tests/gmail-intake-store.test.ts — regression tests for
// lib/gmail-intake-store.ts (ADR-0009 in Atlas: PostgreSQL cutover — the live Gmail intake scheduler uses the async DbDriver API.
// These tests exercise the same API on an explicit throw-away PostgreSQL DbDriver so
// backend-neutral store semantics stay covered without a production PostgreSQL path.

import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import {
  loadCheckpointAsync, saveCheckpointAsync, loadLearnedSendersAsync, saveLearnedSendersAsync,
} from '../lib/gmail-intake-store.ts';

async function freshDb() {
  const db = new DbDriver(':memory:');
  return db;
}

// ---------------------------------------------------------------------------
// Checkpoint round trip
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  const checkpoint = { processed_message_ids: ['abc123', 'def456', 'ghi789'], last_run_iso: '2026-08-22T00:00:00.000Z' };
  await saveCheckpointAsync(db, checkpoint);
  const loaded = await loadCheckpointAsync(db);
  if (JSON.stringify([...loaded.processed_message_ids].sort()) === JSON.stringify([...checkpoint.processed_message_ids].sort())
    && loaded.last_run_iso === checkpoint.last_run_iso) {
    pass('checkpoint round-trips processed_message_ids and last_run_iso exactly');
  } else {
    fail(`checkpoint round trip mismatch: ${JSON.stringify(loaded)}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// Checkpoint: empty state degrades gracefully
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  const loaded = await loadCheckpointAsync(db);
  if (Array.isArray(loaded.processed_message_ids) && loaded.processed_message_ids.length === 0 && loaded.last_run_iso === null) {
    pass('an empty db yields an empty checkpoint (processed_message_ids: [], last_run_iso: null) — matches loadCheckpoint()\'s file-absent default');
  } else {
    fail(`empty checkpoint degraded incorrectly: ${JSON.stringify(loaded)}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// Checkpoint: full replace on re-save (not an append)
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  await saveCheckpointAsync(db, { processed_message_ids: ['a', 'b'], last_run_iso: '2026-01-01T00:00:00.000Z' });
  await saveCheckpointAsync(db, { processed_message_ids: ['c'], last_run_iso: '2026-01-02T00:00:00.000Z' });
  const loaded = await loadCheckpointAsync(db);
  if (loaded.processed_message_ids.length === 1 && loaded.processed_message_ids[0] === 'c') {
    pass('saveCheckpoint replaces the full set rather than appending (matches the scheduler\'s own full-checkpoint overwrite semantics)');
  } else {
    fail(`saveCheckpoint did not fully replace: ${JSON.stringify(loaded)}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// Learned senders round trip
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  const data = {
    'jobleads.com': { count_seen: 3, count_imported: 2, first_seen: 'Sun, 16 Aug 2026 00:00:00 +0000', last_seen: 'Mon, 17 Aug 2026 00:00:00 +0000' },
    'linkedin.com': { count_seen: 5, count_imported: 0, first_seen: 'Sat, 15 Aug 2026 00:00:00 +0000', last_seen: 'Sat, 15 Aug 2026 00:00:00 +0000' },
  };
  await saveLearnedSendersAsync(db, data);
  const loaded = await loadLearnedSendersAsync(db);
  if (JSON.stringify(loaded) === JSON.stringify(data)) {
    pass('learned senders round-trip exactly (all four fields per domain)');
  } else {
    fail(`learned senders round trip mismatch: ${JSON.stringify(loaded)} vs ${JSON.stringify(data)}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// Real-data equivalence: the actual live state files (if present) migrate
// with zero loss — read-only, never touches the real files or the real
// PostgreSQL test database (uses an isolated in-memory db).
// ---------------------------------------------------------------------------
{
  const { existsSync, readFileSync } = await import('fs');
  const checkpointPath = 'data/gmail-intake-checkpoint.json';
  const learnedPath = 'data/gmail-intake-learned-senders.json';
  if (existsSync(checkpointPath) || existsSync(learnedPath)) {
    const sourceCheckpoint = existsSync(checkpointPath) ? JSON.parse(readFileSync(checkpointPath, 'utf-8')) : { processed_message_ids: [], last_run_iso: null };
    const sourceLearned = existsSync(learnedPath) ? JSON.parse(readFileSync(learnedPath, 'utf-8')) : {};
    const db = await freshDb();
    await saveCheckpointAsync(db, sourceCheckpoint);
    await saveLearnedSendersAsync(db, sourceLearned);
    const loadedCheckpoint = await loadCheckpointAsync(db);
    const loadedLearned = await loadLearnedSendersAsync(db);
    const idsMatch = new Set(loadedCheckpoint.processed_message_ids).size === new Set(sourceCheckpoint.processed_message_ids || []).size
      && (sourceCheckpoint.processed_message_ids || []).every(id => loadedCheckpoint.processed_message_ids.includes(id));
    const learnedMatch = JSON.stringify(loadedLearned) === JSON.stringify(sourceLearned);
    if (idsMatch && loadedCheckpoint.last_run_iso === (sourceCheckpoint.last_run_iso ?? null) && learnedMatch) {
      pass(`real Gmail intake state migrates with exact equivalence (${(sourceCheckpoint.processed_message_ids || []).length} message ids, ${Object.keys(sourceLearned).length} learned-sender domains)`);
    } else {
      fail('real-data Gmail intake state migration lost or altered data');
    }
    await db.close();
  } else {
    pass('no live Gmail intake state files in this checkout — equivalence check skipped');
  }
}
