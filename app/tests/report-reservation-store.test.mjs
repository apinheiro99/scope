// tests/report-reservation-store.test.mjs — regression tests for
// lib/report-reservation-store.mjs (ADR-0010 in Atlas: replaces
// reserve-report-num.mjs's file-based NNN-RESERVED.md sentinels with a
// transactional canonical database table, without weakening the atomic "claim or fail"
// race protection the O_CREAT|O_EXCL file version had).

import { pass, fail } from './helpers.mjs';
import {
  openStore, claimNumber, releaseNumber, getReservation, reservedNumbers, gcStale,
} from '../lib/report-reservation-store.mjs';


async function freshDb() { return openStore(':memory:'); }

// ---------------------------------------------------------------------------
// Atomic claim: first caller wins, second is refused
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  const first = await claimNumber(db, 42, { token: 'token-a', pid: process.pid });
  const second = await claimNumber(db, 42, { token: 'token-b', pid: process.pid });
  if (first === true && second === false) {
    pass('claimNumber: first claim succeeds, a second claim on the same number fails (same guarantee as O_CREAT|O_EXCL)');
  } else {
    fail(`claim race guarantee broken: first=${first}, second=${second}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// Release requires the owning token, unless forced
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  await claimNumber(db, 5, { token: 'not-a-owner-token', pid: process.pid });
  const wrongToken = await releaseNumber(db, 5, { token: 'not-a-not-the-owner' });
  const stillThere = await getReservation(db, 5) != null;
  if (wrongToken === false && stillThere) {
    pass('releaseNumber refuses to release a reservation it does not own (mirrors releaseSlot\'s token check)');
  } else {
    fail('releaseNumber released a reservation with the wrong token');
  }
  const forced = await releaseNumber(db, 5, { force: true });
  if (forced === true && await getReservation(db, 5) == null) {
    pass('releaseNumber with force:true releases regardless of token');
  } else {
    fail('force release did not work');
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// getReservation / reservedNumbers
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  await claimNumber(db, 1, { token: 't1', pid: 111 });
  await claimNumber(db, 2, { token: 't2', pid: 222 });
  const reservation = await getReservation(db, 1);
  if (reservation && reservation.token === 't1' && reservation.pid === 111 && typeof reservation.created_at === 'string') {
    pass('getReservation returns the full owner record (pid, token, created_at)');
  } else {
    fail(`getReservation shape wrong: ${JSON.stringify(reservation)}`);
  }
  const nums = await reservedNumbers(db);
  if (nums.has(1) && nums.has(2) && nums.size === 2) {
    pass('reservedNumbers returns every currently-claimed number');
  } else {
    fail(`reservedNumbers wrong: ${JSON.stringify([...nums])}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// gcStale: age AND dead-process, not either alone
// ---------------------------------------------------------------------------
{
  const db = await freshDb();
  const now = Date.now();
  await db.exec('INSERT INTO report_reservations (report_num, token, pid, created_at) VALUES (?, ?, ?, ?)', [200, 'stale-dead', 1, new Date(now - 5 * 60 * 60 * 1000).toISOString()]);
  await db.exec('INSERT INTO report_reservations (report_num, token, pid, created_at) VALUES (?, ?, ?, ?)', [201, 'stale-alive', 2, new Date(now - 5 * 60 * 60 * 1000).toISOString()]);
  await db.exec('INSERT INTO report_reservations (report_num, token, pid, created_at) VALUES (?, ?, ?, ?)', [202, 'fresh-dead', 1, new Date(now - 60 * 1000).toISOString()]);

  const removed = await gcStale(db, {
    maxAgeMs: 4 * 60 * 60 * 1000,
    processIsAlive: (pid) => pid === 2, // only pid 2 ("alive") is alive
  });

  const still200 = await getReservation(db, 200) == null; // stale + dead -> removed
  const still201 = await getReservation(db, 201) != null; // stale but ALIVE -> kept
  const still202 = await getReservation(db, 202) != null; // fresh (even though "dead") -> kept, not stale yet

  if (removed === 1 && still200 && still201 && still202) {
    pass('gcStale removes only reservations that are BOTH stale (age) AND owned by a dead process');
  } else {
    fail(`gcStale selectivity wrong: removed=${removed}, 200-gone=${still200}, 201-kept=${still201}, 202-kept=${still202}`);
  }
  await db.close();
}

// ---------------------------------------------------------------------------
// Reservation persists across a close/re-open (durable, like a file would be)
// ---------------------------------------------------------------------------
{
  const { mkdtempSync, rmSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const dir = mkdtempSync(join(tmpdir(), 'report-reservation-store-persist-'));
  const path = join(dir, 'scope-test');
  try {
    const db1 = await openStore(path);
    await claimNumber(db1, 7, { token: 'durable', pid: process.pid });
    await db1.close();

    const db2 = await openStore(path); // simulates a process restart
    const reservation = await getReservation(db2, 7);
    if (reservation && reservation.token === 'durable') {
      pass('a reservation survives closing and re-opening the database file (restart) — same durability a file sentinel had');
    } else {
      fail('reservation did not survive a close/re-open cycle');
    }
    await db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
