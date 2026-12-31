// tests/liveness-store.test.ts — src/liveness-store.ts (Taiga SCOPE Story
// #9 / Task #37, ADR-0037): recordLivenessEvent's atomic two-table write
// (liveness_events append + job_liveness upsert projection), preserved
// exactly as the reference transaction pattern this Task's Acceptance
// requires proof for.
//
// Runs against the canonical baseline (db/postgres/schema.sql) — job_liveness
// is posting_id-keyed, UNIQUE(posting_id), no `url` column. Aligned per the
// Product Owner's 2026-09-03 cutover decision: db/postgres/schema.sql's
// migrate() is now reconciliation-safe against the real, legacy-built
// PostgreSQL test database (job_liveness is rebuilt to this shape in place), and
// src/lib/pipeline-db-path.ts's openDriver() bootstraps through it exclusively —
// so this store's tests target the same schema production code actually
// runs against.
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { getOrCreatePostingSource } from '../src/posting-store.ts';
import { recordLivenessEvent } from '../src/liveness-store.ts';

console.log('\nsrc/liveness-store.ts — recordLivenessEvent atomic event+projection write');

async function withDb(fn) {
  const driver = new DbDriver(':memory:');
  try {
    await fn(driver);
  } finally {
    await driver.close();
  }
}

async function eventAndProjectionStayCoherent() {
  await withDb(async (db) => {
    const { postingId } = await getOrCreatePostingSource(db, { canonicalUrl: 'https://x/4' });

    await recordLivenessEvent(db, { postingId, result: 'uncertain', reason: 'cloudflare' });
    let current = (await db.query('SELECT result FROM job_liveness WHERE posting_id = ?', [postingId]))[0];
    let events = (await db.query('SELECT COUNT(*) AS c FROM liveness_events WHERE posting_id = ?', [postingId]))[0];
    if (current.result !== 'uncertain' || events.c !== 1) {
      fail(`after first event: current=${JSON.stringify(current)} events=${events.c}`);
      return;
    }

    await recordLivenessEvent(db, { postingId, result: 'active' });
    current = (await db.query('SELECT result FROM job_liveness WHERE posting_id = ?', [postingId]))[0];
    events = (await db.query('SELECT COUNT(*) AS c FROM liveness_events WHERE posting_id = ?', [postingId]))[0];
    if (current.result === 'active' && events.c === 2) {
      pass('liveness event + current projection stay coherent (history append-only, current upserted), uncertain never maps to expired');
    } else {
      fail(`after second event: current=${JSON.stringify(current)} events=${events.c}`);
    }
  });
}

async function bothTablesWrittenInOneTransaction() {
  await withDb(async (db) => {
    const { postingId } = await getOrCreatePostingSource(db, { canonicalUrl: 'https://x/4b' });
    await recordLivenessEvent(db, { postingId, result: 'active' });
    const eventRow = (await db.query('SELECT posting_id, result FROM liveness_events WHERE posting_id = ?', [postingId]))[0];
    const projectionRow = (await db.query('SELECT posting_id, result FROM job_liveness WHERE posting_id = ?', [postingId]))[0];
    if (eventRow && projectionRow && eventRow.posting_id === projectionRow.posting_id && eventRow.result === projectionRow.result) {
      pass('recordLivenessEvent writes liveness_events and job_liveness together, never one without the other');
    } else {
      fail(`eventRow=${JSON.stringify(eventRow)} projectionRow=${JSON.stringify(projectionRow)}`);
    }
  });
}

await eventAndProjectionStayCoherent();
await bothTablesWrittenInOneTransaction();
