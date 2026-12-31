/**
 * tracker.ts — PostgreSQL engine and CLI for the applications tracker.
 *
 * PostgreSQL's `applications`/`status_events` tables (plus the `tracker.header_line`
 * runtime_setting) are the ONLY operational source of truth (ADR-0008; Taiga SCOPE Task #839,
 * Story #836, Issue #834). data/applications.md is a GENERATED, export-only view, regenerated
 * after every write by lib/tracker-write.ts. Nothing reads it back automatically: editing it
 * cannot change canonical state, and no command re-syncs from it.
 *
 * This module owns the markdown<->row parsing (parseTrackerText/renderMarkdownFromDb) used by
 * the DB-first write path and by the explicit one-time `import` admin action below.
 *
 * Uses the canonical DbDriver; production is PostgreSQL, while explicit throw-away PostgreSQL targets remain test-only.
 *
 * Usage:
 *   node src/tracker/service.ts import [--check]           # EXPLICIT admin action: load a historical applications.md into the DB
 *                                               # --check: diagnose only, no write; exit 1 if issues found
 *   node src/tracker/service.ts query [--status Applied] [--company acme] [--role designer]
 *                          [--since 2026-01-01] [--id N] [--limit 20] [--json]
 *   node src/tracker/service.ts history --id N             # status transition log
 *   node src/tracker/service.ts export [--out FILE]        # render the generated view FROM the DB (stdout by default)
 *   node src/tracker/service.ts delete --num N [--dry-run] # remove one application row from the DB + regenerate the view
 */

import { readFileSync, copyFileSync, existsSync, mkdirSync, statSync } from 'fs';
import { dirname, resolve } from 'path';
import { pathToFileURL } from 'url';
import * as yaml from 'js-yaml';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { resolveColumns } from './parse.mjs';
import {
  canonicalizeTrackerPath, openTrackerTransaction, writeFileAtomic,
// @ts-expect-error no .d.ts for this untyped .mjs lib
} from './utils.mjs';
import { DbDriver, runtimeDatabaseTarget } from '../db/driver.ts';
import { systemToday } from '../system-time.ts';

type Colmap = Record<string, number>;

export interface TrackerStates {
  byKey: Map<string, string>;
  labels: string[];
}
export interface TrackerDiagnostics {
  mojibake: number;
  scoreInStatus: number;
  unknownStatus: number;
  badId: number;
  badDate: number;
  strayPipes: number;
  duplicateIds: number[];
}
export type TrackerExtras = Partial<Record<'location' | 'via' | 'url' | 'applylink' | 'followup', string>>;
export interface TrackerApp {
  id: number;
  pos: number;
  date: string;
  company: string;
  role: string;
  score: string;
  status: string;
  pdf: string;
  report: string;
  notes: string;
  extras: TrackerExtras;
}
/** A row of the `applications` table as read back from PostgreSQL. */
export interface TrackerRow {
  id: number;
  pos: number;
  date: string;
  company: string;
  role: string;
  score: string;
  status: string;
  pdf: string;
  report: string;
  notes: string;
  location?: string | null;
  via?: string | null;
  url?: string | null;
  applylink?: string | null;
  followup?: string | null;
  posting_id?: number | null;
}
type MarkdownRow = [string, string, string, string, string, string, string, string, string, TrackerExtras];

// runtime_settings key that carries the generated view's header layout (migration
// v18 folded the former `meta` table into runtime_settings under this prefix).
const HEADER_LINE_KEY = 'tracker.header_line';

export const MD_PATH = process.env.SCOPE_TRACKER || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}data/applications.md`;
// PostgreSQL is the canonical operational database. SCOPE_TRACKER_DB remains
// an explicit sandbox override for hermetic tests; the canonical fallback is
// resolved through SCOPE_DATABASE_URL and can never silently reopen PostgreSQL.
export const DB_PATH = runtimeDatabaseTarget();

// PostgreSQL must never open the source of truth itself (an explicit
const STATES_PATH = 'templates/states.yml';
export const HEADER = '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |';
export const SEPARATOR = '|---|------|---------|------|-------|--------|-----|--------|-------|';

// ── canonical database connection ────────────────────────────────────

export async function openDb(dbPath: string = runtimeDatabaseTarget()): Promise<DbDriver> {
  const db = new DbDriver(dbPath);
  return db;
}

// ── Canonical states (templates/states.yml is the source of truth) ──

export function loadStates(): TrackerStates {
  if (!existsSync(STATES_PATH)) {
    console.error(`Error: ${STATES_PATH} not found — cannot validate statuses. Run from the SCOPE root.`);
    process.exit(1);
  }
  const doc = yaml.load(readFileSync(STATES_PATH, 'utf-8')) as { states?: { label?: string; id?: string | number; aliases?: unknown[] }[] } | undefined;
  const byKey = new Map<string, string>(); // lowercased label/alias → canonical label
  const labels: string[] = [];
  for (const s of doc?.states || []) {
    if (!s?.label) continue;
    labels.push(s.label);
    byKey.set(s.label.toLowerCase(), s.label);
    if (s.id) byKey.set(String(s.id).toLowerCase(), s.label);
    for (const alias of s.aliases || []) byKey.set(String(alias).toLowerCase(), s.label);
  }
  return { byKey, labels };
}

// Strip markdown bold, trailing dates, and surrounding noise, then resolve
// against canonical labels/aliases. Returns the canonical label or null.
function normalizeStatus(raw: unknown, states: TrackerStates): string | null {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/\*\*/g, '')
    .replace(/\(?\d{4}-\d{2}-\d{2}\)?/g, '')
    .trim()
    .toLowerCase();
  return states.byKey.get(cleaned) || null;
}

const SCORE_RE = /^\*{0,2}(\d+(?:\.\d+)?\/5)\*{0,2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Mojibake left by a UTF-8 → GBK → UTF-8 round trip: an em-dash cell becomes
// "鈥?" / "鈥�" variants. Only short placeholder cells are repaired — free-text
// notes are preserved as-is rather than risk corrupting real content.
function repairPlaceholder(cell: string): string {
  if (/^鈥.{0,2}$/.test(cell) || cell === '�') return '—';
  return cell;
}

// ── Markdown parsing ────────────────────────────────────────────────

// Optional extra fields tracker-parse.mjs's header-aware colmap already
// recognizes across the tracker's other scripts. Carried through so a
// DB-first write (lib/tracker-write.ts, ADR-0008) never drops one.
const EXTRA_FIELDS = ['location', 'via', 'url', 'applylink', 'followup'] as const;

function parseMarkdownRows(text: string, diag?: TrackerDiagnostics): MarkdownRow[] {
  const lines = text.split('\n');
  // Map columns by header name (tracker-parse.mjs, #954) so a customized layout
  // (e.g. an inserted Location column) can't shift Score into Status. Falls back
  // to the legacy fixed 9-column layout when no header row is found.
  const colmap: Colmap = resolveColumns(lines);
  // Expected `split('|')` width: highest mapped index + the trailing empty cell.
  const width = Math.max(...Object.values(colmap)) + 2;
  const rows: MarkdownRow[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('|')) continue;
    let parts = t.split('|').map(c => c.trim());
    if (parts.length < 3) continue; // needs at least one real cell
    if ((parts[colmap.num] ?? '') === '#' || /^[-: ]*$/.test(parts.join(''))) continue; // header / separator
    if (parts.length > width && colmap.notes === width - 2) {
      // Stray pipes inside the trailing free-text column → fold back into notes.
      parts = [...parts.slice(0, colmap.notes), parts.slice(colmap.notes, parts.length - 1).join(' | '), ''];
      if (diag) diag.strayPipes++;
    }
    const at = (k: string): string => (colmap[k] != null ? (parts[colmap[k]] ?? '') : '');
    const extras: TrackerExtras = {};
    for (const f of EXTRA_FIELDS) if (colmap[f] != null) extras[f] = at(f);
    rows.push([at('num'), at('date'), at('company'), at('role'), at('score'), at('status'), at('pdf'), at('report'), at('notes'), extras]);
  }
  return rows;
}

// Remove every table row whose first cell (the application number) equals `num`,
// preserving the rest of the file (header, separators, spacing, other rows)
// byte-for-byte. Pure: returns { removed, removedCount, report, newContent }.
// `report` is the report-column value of the first removed row, so callers can
// surface the now-orphaned report file. Numbers are unique in practice, but any
// duplicates are all removed.
export function removeRowByNum(content: string, num: string | number) {
  const target = String(num).trim();
  const lines = content.split('\n');
  // Header-aware report-column lookup (#954) — fixed index 7 read the wrong
  // cell on customized layouts (e.g. with a Location column).
  const colmap: Colmap = resolveColumns(lines);
  let removedCount = 0;
  let report: string | null = null;
  const kept = lines.filter((line) => {
    const t = line.trim();
    if (!t.startsWith('|')) return true; // non-table line — keep verbatim
    const parts = t.split('|').map((c) => c.trim());
    const numCell = parts[colmap.num] ?? '';
    if (numCell === '#' || /^[-: ]*$/.test(parts.join(''))) return true; // header / separator
    if (numCell === target) {
      removedCount++;
      if (report === null) report = (colmap.report != null ? parts[colmap.report] : '') || null;
      return false;
    }
    return true;
  });
  return { removed: removedCount > 0, removedCount, report, newContent: kept.join('\n') };
}

// Parse + normalize the markdown into rows for the explicit `import`. The file itself is
// never modified; the diagnostics tell the user what to fix in it before importing.
function parseTracker(states: TrackerStates) {
  return parseTrackerText(readFileSync(MD_PATH, 'utf-8'), states);
}

/**
 * Same parsing/normalization pipeline as parseTracker(), but takes markdown
 * text directly instead of reading MD_PATH — used by the DB-first write path
 * (set-status.ts / merge-tracker.mjs, ADR-0008 in Atlas) to fold their
 * in-memory mutated content into the DB without a round trip through the
 * filesystem.
 * @param opts preserveEmpty (default false):
 *   when true, an empty score/pdf/report cell is kept empty rather than
 *   defaulted to '—'/'❌'/'—'. The old file-based `sync` (a read-only,
 *   derived-index normalization) keeps defaulting — harmless there since it
 *   never wrote back to the file. The DB-first write path
 *   (lib/tracker-write.ts, ADR-0008) passes preserveEmpty:true because that
 *   normalization now feeds the REAL regenerated markdown: merge-tracker.mjs
 *   deliberately preserves a genuinely blank PDF/score/report cell (see its
 *   own tests) rather than inventing a default, and silently "fixing" one on
 *   every write would be a real, visible content change.
 */
export function parseTrackerText(text: string, states: TrackerStates, { preserveEmpty = false }: { preserveEmpty?: boolean } = {}) {
  // duplicateIds is DISTINCT from badId: badId also fires for a missing or
  // malformed id (safe to silently assign a fresh one — that row never had a
  // stable identity to begin with). A genuine duplicate means two DIFFERENT
  // rows currently share one visible tracker number — the markdown format
  // tolerates that (set-status.ts's own #1704 --role disambiguation exists
  // BECAUSE of it), but the DB's `id` is a hard uniqueness constraint. The
  // DB-first write path (lib/tracker-write.ts) refuses to silently
  // renumber a real duplicate rather than risk shifting which number a row
  // the user knows by number resolves to.
  const diag: TrackerDiagnostics = { mojibake: 0, scoreInStatus: 0, unknownStatus: 0, badId: 0, badDate: 0, strayPipes: 0, duplicateIds: [] };
  const rows = parseMarkdownRows(text, diag);

  const usedIds = new Set<number>();
  let maxId = 0;
  const apps: TrackerApp[] = [];

  for (const cells of rows) {
    let [idRaw, date, company, role, score, status, pdf, report, notes] = cells;
    const extras = cells[9];

    const before = [score, pdf, report].join('|');
    score = repairPlaceholder(score);
    pdf = repairPlaceholder(pdf);
    report = repairPlaceholder(report);
    if ([score, pdf, report].join('|') !== before) diag.mojibake++;

    // Score sitting in the status column (column drift)
    const scoreInStatus = status.match(SCORE_RE);
    if (scoreInStatus) {
      if (!SCORE_RE.test(score)) score = scoreInStatus[1];
      status = 'Evaluated';
      diag.scoreInStatus++;
    }

    const canonical = normalizeStatus(status, states);
    if (!canonical) {
      notes = notes ? `${notes} [sync: original status "${status}"]` : `[sync: original status "${status}"]`;
      status = 'Evaluated';
      diag.unknownStatus++;
    } else {
      status = canonical;
    }

    let id = parseInt(idRaw, 10);
    if (!Number.isInteger(id) || id <= 0) {
      id = 0; // assign after the pass, once maxId is known
      diag.badId++;
    } else if (usedIds.has(id)) {
      diag.duplicateIds.push(id);
      id = 0; // assign after the pass, once maxId is known (sync/read path only)
      diag.badId++;
    } else {
      usedIds.add(id);
      if (id > maxId) maxId = id;
    }

    if (!DATE_RE.test(date)) diag.badDate++; // kept as-is — flagged, not destroyed

    apps.push({
      id, pos: apps.length, date, company, role, status, notes, extras: extras || {},
      score: preserveEmpty ? score : (score || '—'),
      pdf: preserveEmpty ? pdf : (pdf || '❌'),
      report: preserveEmpty ? report : (report || '—'),
    });
  }
  for (const app of apps) if (app.id === 0) app.id = ++maxId;

  // Verbatim header line — lets renderMarkdownFromDb reconstruct a
  // non-canonical layout (extra Via/Location/URL/... columns, ADR-0008)
  // exactly rather than only ever emitting the fixed canonical 9 columns.
  const headerLine = text.split('\n').find(l => {
    const t = l.trim();
    if (!t.startsWith('|')) return false;
    const cells = t.split('|').map(c => c.trim());
    return cells[1] === '#';
  }) || HEADER;

  return { apps, diag, headerLine };
}

// ── Import (explicit one-time load of a historical applications.md) ─────────

function reportDiagnostics(diag: TrackerDiagnostics): number {
  const total = Object.values(diag).reduce<number>((a, b) => a + (Array.isArray(b) ? 0 : b), 0);
  if (total === 0) {
    console.error('No corruption detected — the file loads cleanly.');
    return 0;
  }
  console.error(`Corruption detected in ${MD_PATH} (normalized on import only — the file is untouched):`);
  if (diag.mojibake) console.error(`  ${diag.mojibake} mojibake placeholder cell(s)`);
  if (diag.scoreInStatus) console.error(`  ${diag.scoreInStatus} score(s) sitting in the status column`);
  if (diag.unknownStatus) console.error(`  ${diag.unknownStatus} non-canonical status(es), imported as Evaluated (original kept in notes)`);
  if (diag.badId) console.error(`  ${diag.badId} missing/duplicate id(s), reassigned on import`);
  if (diag.badDate) console.error(`  ${diag.badDate} malformed date(s), kept as-is`);
  if (diag.strayPipes) console.error(`  ${diag.strayPipes} row(s) with stray pipes, folded into notes`);
  console.error('Fix the file, then re-run the import.');
  return total;
}

/** Load the file at MD_PATH into the DB. Only called by the explicit admin import. */
export async function importMarkdown(db: DbDriver, states: TrackerStates) {
  const { apps, diag, headerLine } = parseTracker(states);
  await applyAppsToDb(db, apps, { headerLine });
  return { apps, diag };
}

/**
 * DB-first write half of importMarkdown. PostgreSQL remains the source of truth;
 * application rows are upserted so an existing posting_id bridge is never erased.
 */
export async function applyAppsToDb(
  db: DbDriver,
  apps: TrackerApp[],
  { headerLine }: { headerLine?: string } = {},
): Promise<void> {
  const today = systemToday();
  await db.transaction(async (tx) => {
    const ids = apps.map((a) => a.id);
    const latestRows = await tx.query<{ app_id: number; status: string }>(
      `SELECT e.app_id, e.status
         FROM status_events e
         JOIN (SELECT app_id, MAX(id) AS id FROM status_events GROUP BY app_id) latest ON latest.id = e.id`,
    );
    const latest = new Map(latestRows.map((r) => [Number(r.app_id), r.status]));

    for (const a of apps) {
      await tx.exec(
        `INSERT INTO applications
           (id, pos, date, company, role, score, status, pdf, report, notes, location, via, url, applylink, followup)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           pos = excluded.pos, date = excluded.date, company = excluded.company, role = excluded.role,
           score = excluded.score, status = excluded.status, pdf = excluded.pdf, report = excluded.report,
           notes = excluded.notes, location = excluded.location, via = excluded.via, url = excluded.url,
           applylink = excluded.applylink, followup = excluded.followup`,
        [a.id, a.pos, a.date, a.company, a.role, a.score, a.status, a.pdf, a.report, a.notes,
         a.extras?.location ?? null, a.extras?.via ?? null, a.extras?.url ?? null,
         a.extras?.applylink ?? null, a.extras?.followup ?? null],
      );
      const previous = latest.get(a.id);
      if (previous == null) await tx.exec("INSERT INTO status_events (app_id, status, date) VALUES (?, ?, ?)", [a.id, a.status, DATE_RE.test(a.date) ? a.date : today]);
      else if (previous !== a.status) await tx.exec("INSERT INTO status_events (app_id, status, date) VALUES (?, ?, ?)", [a.id, a.status, today]);
    }

    if (ids.length === 0) {
      await tx.exec("DELETE FROM status_events");
      await tx.exec("DELETE FROM applications");
    } else {
      const marks = ids.map(() => "?").join(",");
      await tx.exec(`DELETE FROM status_events WHERE app_id NOT IN (${marks})`, ids);
      await tx.exec(`DELETE FROM applications WHERE id NOT IN (${marks})`, ids);
    }

    if (headerLine) {
      await tx.exec(
        `INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [HEADER_LINE_KEY, headerLine, new Date().toISOString()],
      );
    }
  });
}

async function importCmd(args: string[]): Promise<void> {
  if (!existsSync(MD_PATH)) {
    console.error(`Error: ${MD_PATH} not found — nothing to import.`);
    process.exit(1);
  }
  const states = loadStates();

  if (args.includes('--check')) {
    const { apps, diag } = parseTracker(states);
    console.error(`Parsed ${apps.length} data rows from ${MD_PATH}`);
    const issues = reportDiagnostics(diag);
    console.error('(--check — nothing written)');
    process.exit(issues > 0 ? 1 : 0);
  }

  const db = await openDb();
  try {
    const { apps, diag } = await importMarkdown(db, states);
    console.error(`Imported ${apps.length} applications from ${MD_PATH} into the canonical database`);
    reportDiagnostics(diag);
  } finally {
    await db.close();
  }
}

// ── Query helpers ───────────────────────────────────────────────────

function flagValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] !== undefined && !args[idx + 1].startsWith('--')) return args[idx + 1];
  const kv = args.find(a => a.startsWith(flag + '='));
  return kv ? kv.split('=').slice(1).join('=') : null;
}

export function rowToMarkdown(r: TrackerRow): string {
  const clean = (v: unknown) => String(v ?? '').replace(/\|/g, '│').replace(/\r?\n/g, ' ');
  return `| ${r.id} | ${clean(r.date)} | ${clean(r.company)} | ${clean(r.role)} | ${clean(r.score)} | ${clean(r.status)} | ${clean(r.pdf)} | ${clean(r.report)} | ${clean(r.notes)} |`;
}

/**
 * Value for one field name on a DB row — canonical fields read directly,
 * `num` maps to `id`, everything else (location/via/url/applylink/followup)
 * reads the row's optional extra column. Unknown field names (a header cell
 * this version doesn't recognize) render as ''.
 * @param r a row from the applications table
 * @param field canonical field name (tracker-parse.mjs's vocabulary)
 */
function fieldValue(r: TrackerRow, field: string): string | number {
  const row = r as unknown as Record<string, string | number | null | undefined>;
  if (field === 'num') return r.id;
  return row[field] ?? ''; // extras: null (column absent for this tracker) -> ''
}

/**
 * Renders one row using an explicit column layout (colmap: field name ->
 * split('|') index) instead of the fixed canonical 9 columns — used by
 * renderMarkdownFromDb to reproduce a tracker's actual header (extra
 * Via/Location/URL/... columns included, at their original position).
 */
function rowToMarkdownWithLayout(r: TrackerRow, colmap: Colmap): string {
  const clean = (v: unknown) => String(v ?? '').replace(/\|/g, '│').replace(/\r?\n/g, ' ');
  const width = Math.max(...Object.values(colmap));
  const cells: string[] = new Array(width).fill('');
  for (const [field, idx] of Object.entries(colmap)) cells[idx - 1] = clean(fieldValue(r, field));
  return `| ${cells.join(' | ')} |`;
}

/**
 * Renders data/applications.md's full text FROM the database — the
 * DB-is-truth direction (ADR-0008 in Atlas, RFC #918 phase 2). Used by
 * set-status.ts / merge-tracker.mjs after they mutate the DB directly, so
 * the markdown file becomes a byte-consistent generated view rather than an
 * independently-mutated copy. Reproduces the tracker's actual column layout
 * (extra Via/Location/URL/... columns, if any) from the `tracker.header_line`
 * runtime_setting set by applyAppsToDb — never silently collapses to the canonical 9
 * columns the way an older version of this function did.
 */
export async function renderMarkdownFromDb(db: DbDriver): Promise<string> {
  const rows = await db.query<TrackerRow>('SELECT * FROM applications ORDER BY pos');
  const header = await db.query<{ value: string }>('SELECT value FROM runtime_settings WHERE key = ?', [HEADER_LINE_KEY]);
  const headerLine = header[0]?.value || HEADER;
  const colmap: Colmap = resolveColumns([headerLine]);
  const separator = headerLine === HEADER ? SEPARATOR : `|${Object.keys(colmap).map(() => '---').join('|')}|`;
  return [
    '# Applications Tracker',
    '',
    headerLine,
    separator,
    ...rows.map(r => rowToMarkdownWithLayout(r, colmap)),
    '',
  ].join('\n');
}

async function query(args: string[]): Promise<void> {
  const db = await openDb();
  const states = loadStates();

  const where: string[] = [];
  const params: (string | number)[] = [];
  const status = flagValue(args, '--status');
  if (status) {
    const canonical = normalizeStatus(status, states);
    if (!canonical) { console.error(`Error: unknown status "${status}". Canonical: ${states.labels.join(', ')}`); process.exit(1); }
    where.push('status = ?'); params.push(canonical);
  }
  const company = flagValue(args, '--company');
  if (company) { where.push('company LIKE ?'); params.push(`%${company}%`); }
  const role = flagValue(args, '--role');
  if (role) { where.push('role LIKE ?'); params.push(`%${role}%`); }
  const since = flagValue(args, '--since');
  if (since) {
    if (!DATE_RE.test(since)) { console.error('Error: --since must be YYYY-MM-DD'); process.exit(1); }
    where.push('date >= ?'); params.push(since);
  }
  const id = flagValue(args, '--id');
  if (id) { where.push('id = ?'); params.push(parseInt(id, 10)); }

  let sql = 'SELECT id, date, company, role, score, status, pdf, report, notes FROM applications'
    + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY id DESC';
  const limit = parseInt(flagValue(args, '--limit') || '0', 10);
  if (limit > 0) { sql += ' LIMIT ?'; params.push(limit); }

  try {
    const rows = await db.query<TrackerRow>(sql, params);
    if (args.includes('--json')) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      console.log(HEADER);
      console.log(SEPARATOR);
      for (const r of rows) console.log(rowToMarkdown(r));
      console.error(`\n${rows.length} row(s)`);
    }
  } finally {
    await db.close();
  }
}

async function history(args: string[]): Promise<void> {
  const id = parseInt(flagValue(args, '--id') || '', 10);
  if (!Number.isInteger(id)) { console.error('Error: history requires --id N'); process.exit(1); }
  const db = await openDb();
  try {
    const app = (await db.query<TrackerRow>('SELECT * FROM applications WHERE id = ?', [id]))[0];
    if (!app) { console.error(`Error: no application with id ${id}`); process.exitCode = 1; return; }
    console.log(`#${app.id} ${app.company} — ${app.role}`);
    for (const e of await db.query<{ status: string; date: string }>('SELECT status, date FROM status_events WHERE app_id = ? ORDER BY id', [id])) {
      console.log(`  ${e.date}  ${e.status}`);
    }
  } finally {
    await db.close();
  }
}

// ── Export (index → canonical markdown) ─────────────────────────────
// Regenerates the table from the DB. Used by the round-trip tests (md → db → md must be
// lossless for clean input). It never touches applications.md unless explicitly asked to via --out.

async function exportMd(args: string[]): Promise<void> {
  const outPath = flagValue(args, '--out');
  if (outPath && existsSync(outPath) && statSync(outPath).isDirectory()) {
    console.error(`Error: --out ${outPath} is a directory — pass a file path.`);
    process.exit(1);
  }

  const trackerPath = canonicalizeTrackerPath(MD_PATH);
  const writesTracker = outPath
    ? canonicalizeTrackerPath(outPath) === trackerPath
    : false;
  const trackerTransaction = writesTracker
    ? await openTrackerTransaction(trackerPath)
    : null;

  const db = await openDb();
  try {
    const out = await renderMarkdownFromDb(db);
    const rowCount = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM applications'))[0]?.n ?? 0);

    if (!outPath) {
      process.stdout.write(out);
      return;
    }
    mkdirSync(dirname(outPath) || '.', { recursive: true });
    const writeTarget = writesTracker ? trackerPath : outPath;
    if (existsSync(writeTarget)) {
      copyFileSync(writeTarget, writeTarget + '.bak');
      console.error(`Existing ${outPath} backed up to ${outPath}.bak`);
    }
    if (trackerTransaction) trackerTransaction.replace(out);
    else writeFileAtomic(outPath, out);
    console.error(`Exported ${rowCount} applications to ${outPath}`);
  } finally {
    await db.close();
    trackerTransaction?.close();
  }
}

// ── Main ────────────────────────────────────────────────────────────

// `delete --num N` removes one application row from the DB and regenerates the view.
// The DB is the source: the row set is read from the DB-rendered table, never from the file.
// The write shares merge-tracker's cross-process lock.
async function deleteApp(args: string[]): Promise<void> {
  const num = flagValue(args, '--num');
  if (!num) {
    console.error('Usage: node src/tracker/service.ts delete --num <N> [--dry-run]   (remove one application row by its number)');
    process.exit(1);
  }
  const { readTrackerText, writeTrackerMarkdown } = await import('../../lib/tracker-write.ts');
  if (args.includes('--dry-run')) {
    const { removed, removedCount, report } = removeRowByNum(await readTrackerText(), num);
    if (!removed) {
      console.error(`No application numbered ${num}.`);
      process.exit(1);
    }
    console.error(`Would remove application ${num} (${removedCount} row${removedCount > 1 ? 's' : ''}).`);
    if (report) console.error(`(report file would be orphaned: ${report})`);
    return;
  }

  const trackerTransaction = await openTrackerTransaction(MD_PATH);

  let removal: ReturnType<typeof removeRowByNum>;
  try {
    removal = removeRowByNum(await readTrackerText(), num);
    if (!removal.removed) {
      console.error(`No application numbered ${num}.`);
      process.exitCode = 1;
      return;
    }
    // DB-first (ADR-0008): write the DB from the computed new content, then
    // replace the generated view with the DB-regenerated text through the SAME
    // held transaction/lock every other tracker writer uses.
    const { rendered } = await writeTrackerMarkdown(removal.newContent, { mdPath: MD_PATH, writeFile: false });
    trackerTransaction.replace(rendered);
  } finally {
    trackerTransaction.close();
  }

  const { removedCount, report } = removal;
  console.error(`Removed application ${num} (${removedCount} row${removedCount > 1 ? 's' : ''}) from ${DB_PATH} and regenerated ${MD_PATH}.`);
  if (report) console.error(`Note: report file may now be orphaned — ${report}`);
}

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = { import: importCmd, query, history, export: exportMd, delete: deleteApp };

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const fn = COMMANDS[command];
  if (!fn) {
    console.log('Usage: node src/tracker/service.ts <import|query|history|export|delete> [flags]');
    console.log('See the header comment of this file for examples, or docs/ARCHITECTURE.md#operations-and-runtime.');
    process.exit(command ? 1 : 0);
  }
  await fn(args);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err: Error) => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
