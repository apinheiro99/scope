// PostgreSQL-backed scan-history compatibility view.
import { DbDriver, runtimeDatabaseTarget } from '../src/db/driver.ts';

export const TSV_COLUMNS = [
  'url', 'first_seen', 'portal', 'title', 'company', 'status', 'location',
  'fingerprint', 'posted_at', 'trust_score', 'trust_flags', 'normalized_company',
];
const HEADER_LINE = TSV_COLUMNS.join('\t');

export function deriveDbPath() {
  return runtimeDatabaseTarget();
}

export function parseTsvText(text) {
  const lines = String(text || '').split('\n').filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];
  const [, ...dataLines] = lines;
  return dataLines.map((line) => {
    const cols = line.split('\t');
    const row = {};
    TSV_COLUMNS.forEach((name, i) => { row[name] = cols[i] ?? ''; });
    return row;
  });
}

export function renderRows(rows) {
  const cell = (row, col) => {
    const value = row[col];
    if (value == null) return '';
    if (col !== 'first_seen') return String(value);
    const raw = value instanceof Date ? value.toISOString() : String(value);
    return raw.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? raw;
  };
  const lines = rows.map((row) => TSV_COLUMNS.map((col) => cell(row, col)).join('\t'));
  return [HEADER_LINE, ...lines].join('\n') + '\n';
}

export async function renderTsvText(db) {
  const rows = await db.query('SELECT * FROM scan_history ORDER BY id ASC');
  return renderRows(rows);
}

export async function readText() {
  const db = new DbDriver(runtimeDatabaseTarget());
  try { return await renderTsvText(db); }
  finally { await db.close(); }
}

export async function appendRows(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  await db.transaction(async (tx) => {
    for (const row of rows) {
      const record = {};
      for (const col of TSV_COLUMNS) record[col] = row[col] ?? '';
      if (!record.url) throw new Error('appendRows: row missing required "url"');
      if (!record.first_seen) throw new Error('appendRows: row missing required "first_seen"');
      await tx.exec(
        `INSERT INTO scan_history
          (url,first_seen,portal,title,company,status,location,fingerprint,posted_at,trust_score,trust_flags,normalized_company)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        TSV_COLUMNS.map((col) => record[col]),
      );
    }
  });
}

export async function countRows(db) {
  return Number((await db.query('SELECT COUNT(*) AS n FROM scan_history'))[0]?.n ?? 0);
}
