// lib/report-reservation-store.mjs — canonical DB-backed report-number reservations
// (ADR-0010/ADR-0092). Production uses PostgreSQL through DbDriver; explicit
import { DbDriver, runtimeDatabaseTarget } from '../src/db/driver.ts';
import { systemClock } from './clock-port.mjs';


/** Opens the canonical store, or an explicit sandbox target supplied by a test. */
export async function openStore(path) {
  const explicit = path ?? process.env.SCOPE_DB;
  const target = explicit || runtimeDatabaseTarget();
  const db = new DbDriver(target);
  return db;
}

/** Atomically claim one report number. */
export async function claimNumber(conn, num, { token, pid }, clock = systemClock) {
  const rows = await conn.query(
    `INSERT INTO report_reservations (report_num, token, pid, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(report_num) DO NOTHING
     RETURNING report_num`,
    [num, token, pid, clock.nowIso()],
  );
  return rows.length === 1;
}

/** Release a reservation when ownership matches, or unconditionally in force mode. */
export async function releaseNumber(conn, num, { token, force = false } = {}) {
  if (force) {
    const rows = await conn.query('DELETE FROM report_reservations WHERE report_num = ? RETURNING report_num', [num]);
    return rows.length === 1;
  }
  if (!token) return false;
  const rows = await conn.query(
    'DELETE FROM report_reservations WHERE report_num = ? AND token = ? RETURNING report_num',
    [num, token],
  );
  return rows.length === 1;
}

/** Owner record of a reservation, or null. */
export async function getReservation(conn, num) {
  const row = (await conn.query(
    'SELECT pid, token, created_at FROM report_reservations WHERE report_num = ?',
    [num],
  ))[0];
  return row ? { pid: Number(row.pid), token: row.token, created_at: row.created_at } : null;
}

/** All currently reserved report numbers. */
export async function reservedNumbers(conn) {
  const rows = await conn.query('SELECT report_num FROM report_reservations');
  return new Set(rows.map((r) => Number(r.report_num)));
}

/** Remove old reservations whose owning process is no longer alive. */
export async function gcStale(conn, { maxAgeMs, processIsAlive }) {
  const now = Date.now();
  const rows = await conn.query('SELECT report_num, pid, created_at FROM report_reservations');
  let removed = 0;
  for (const row of rows) {
    const ageMs = now - Date.parse(row.created_at);
    if (Number.isNaN(ageMs) || ageMs <= maxAgeMs) continue;
    if (processIsAlive(Number(row.pid))) continue;
    if (await releaseNumber(conn, Number(row.report_num), { force: true })) removed++;
  }
  return removed;
}
