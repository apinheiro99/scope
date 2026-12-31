/**
 * stats.ts — Lifetime pipeline stats aggregator (zero-token). #1604
 *
 * One JSON contract for "how is my pipeline doing, lifetime": tracker roll-up,
 * cumulative funnel, lifetime scanner totals from scan-history.tsv, portal
 * coverage from portals.yml, and follow-up compliance. Reads durable data
 * files only — no LLM cost anywhere.
 *
 * Run: node src/analytics/stats.ts             (JSON to stdout)
 *      node src/analytics/stats.ts --summary   (human-readable table)
 *
 * Sections degrade to null when their source file is missing, and
 * `metadata.sources` says which files were found — a fresh clone with zero
 * user data emits the full contract shape with null sections.
 *
 * `runs` aggregates the scan_runs table (per-run counters written by scan.ts,
 * #1604 PR-2) — null until the first non-dry scan records a run. Portal health
 * (persistently-dead count) reads source_health_events.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import * as yaml from 'js-yaml';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { validateFlags } from '../../lib/cli-flags.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { resolveColumns, parseTrackerRow } from '../tracker/parse.mjs';
import { readTrackerText } from '../../lib/tracker-write.ts';
import { normalizeStatus, analyzeFromContent } from '../followup/cadence.ts';
import {
  listScanRunsAsync,
  loadHealthEventsAsync,
  readScanHistoryTextAsync,
  computeConsecutiveFailures,
  type HealthRecord,
  type ScanRunRow,
} from '../scan-run-store.ts';
import { DbDriver, runtimeDatabaseTarget } from '../db/driver.ts';
import { systemToday } from '../system-time.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCAN_HISTORY_FILE = join(process.env.SCOPE_PRIVATE_DIR || ROOT, 'data', 'scan-history.tsv');
const FOLLOWUPS_FILE = join(process.env.SCOPE_PRIVATE_DIR || ROOT, 'data', 'follow-ups.md');
const PORTALS_FILE = join(process.env.SCOPE_PRIVATE_DIR || ROOT, 'portals.yml');

const CANONICAL_STATUSES = ['Evaluated', 'Applied', 'Responded', 'Interview', 'Offer', 'Hired', 'Rejected', 'Discarded', 'SKIP'];

// In-flight applications. Deliberately excludes Evaluated: an
// evaluated-but-never-sent row is a candidate, not an application in flight.
// Hired is a terminal success, not in flight, so it is intentionally excluded
// here (but see PURSUED/funnel).
const ACTIVE_STATUSES = new Set(['Applied', 'Responded', 'Interview', 'Offer']);

// Rows that count toward avgScoreApplied — jobs the user actually pursued.
// Plain avgScore mixes in SKIP/Discarded and understates real fit. Hired is
// the fullest pursuit of all, so it belongs here.
const PURSUED_STATUSES = new Set(['Applied', 'Responded', 'Interview', 'Offer', 'Hired', 'Rejected']);

const round1 = (n: number): number => Math.round(n * 10) / 10;
const pct = (part: number, total: number): number => (total > 0 ? round1((part / total) * 100) : 0);

/** Canonical display form ("aplicado" → "Applied", "skip" → "SKIP"); unknown → "Unknown" (counted, never dropped). */
function canonicalStatus(raw: unknown): string {
  const norm = normalizeStatus(String(raw ?? ''));
  if (norm === 'skip') return 'SKIP';
  const cased = norm.charAt(0).toUpperCase() + norm.slice(1);
  return CANONICAL_STATUSES.includes(cased) ? cased : 'Unknown';
}

// ── Tracker roll-up ─────────────────────────────────────────────────

/**
 * Roll up applications.md: counts per canonical status, score stats, pdf and
 * report coverage, in-flight count. Header-aware via tracker-parse.mjs; CRLF
 * input is normalized first (Windows checkouts).
 *
 * @param content - Raw applications.md text.
 */
export function computeTrackerStats(content: string | null | undefined) {
  const lines = String(content ?? '').replace(/\r/g, '').split('\n');
  const colmap = resolveColumns(lines);
  const byStatus: Record<string, number> = Object.fromEntries(CANONICAL_STATUSES.map((s) => [s, 0]));
  let total = 0, scoreSum = 0, scoreCount = 0, topScore = 0, withPdf = 0, withReport = 0, activeApps = 0;
  let pursuedSum = 0, pursuedCount = 0;
  for (const line of lines) {
    const row = parseTrackerRow(line, colmap);
    if (!row) continue;
    total++;
    const status = canonicalStatus(row.status);
    byStatus[status] = (byStatus[status] || 0) + 1;
    if (ACTIVE_STATUSES.has(status)) activeApps++;
    const score = parseFloat(String(row.score || '').replace(/\*/g, ''));
    if (!Number.isNaN(score) && score > 0) {
      scoreSum += score;
      scoreCount++;
      if (score > topScore) topScore = score;
      if (PURSUED_STATUSES.has(status)) { pursuedSum += score; pursuedCount++; }
    }
    if ((row.pdf || '').includes('✅')) withPdf++;
    if (/\[.*\]\(.*\)/.test(row.report || '')) withReport++;
  }
  return {
    total,
    byStatus,
    avgScore: scoreCount > 0 ? round1(scoreSum / scoreCount) : null,
    avgScoreApplied: pursuedCount > 0 ? round1(pursuedSum / pursuedCount) : null,
    topScore: topScore > 0 ? topScore : null,
    pdfPct: pct(withPdf, total),
    reportPct: pct(withReport, total),
    activeApps,
  };
}

/** Map of tracker number → canonical status (for follow-up compliance). */
export function trackerStatusByNum(content: string | null | undefined): Map<number, string> {
  const lines = String(content ?? '').replace(/\r/g, '').split('\n');
  const colmap = resolveColumns(lines);
  const byNum = new Map<number, string>();
  for (const line of lines) {
    const row = parseTrackerRow(line, colmap);
    if (row) byNum.set(row.num, canonicalStatus(row.status));
  }
  return byNum;
}

/**
 * Tracker numbers that followup-cadence.ts's own cadence math already
 * classifies 'cold' (Applied, zero response after applied_max_followups
 * follow-ups). Reuses `analyzeFromContent` — the same function
 * followup-cadence.ts's CLI runs — instead of re-deriving the
 * applied_max_followups/cadence rule here (#2123). A row can only be
 * classified cold when its status is 'applied', so every number returned
 * here is already a subset of ACTIVE_STATUSES.
 *
 * Missing follow-ups content (`null`/absent file, the common case) degrades
 * gracefully: analyzeFromContent treats it as zero logged follow-ups for
 * every row, so nothing can cross the follow-up-count threshold and this
 * returns an empty set — never an error, never a guess.
 *
 * @param trackerContent - Raw applications.md text.
 * @param followupsContent - Raw follow-ups.md text, or null when absent.
 */
export function computeColdAppNums(trackerContent: string, followupsContent: string | null): Set<number> {
  const result = analyzeFromContent(trackerContent, followupsContent || '');
  if (result.error) return new Set();
  return new Set((result.entries as { urgency: string; num: number }[]).filter((e) => e.urgency === 'cold').map((e) => e.num));
}

// ── Cumulative funnel ───────────────────────────────────────────────

/**
 * Cumulative funnel: everX = "reached stage X or beyond, ever". Rejected
 * counts into everApplied (a rejection proves a submission), Hired counts
 * into every stage through everOffer (a landed job proves the offer and
 * everything before it), and each later stage sums itself plus everything
 * beyond it. Rates are relative to everApplied.
 *
 * Keys are deliberately NOT bare status names — `tracker.byStatus.Applied` is
 * "currently in Applied" while `everApplied` is "ever applied"; the same word
 * for two different numbers would read as a bug.
 *
 * Known limitation: statuses are snapshots, so a Rejected row that never got a
 * response is indistinguishable from one rejected after interviews — middle
 * stages are lower bounds until status-transition logging exists (#1428).
 *
 * This is the canonical funnel definition for SCOPE going forward.
 */
export function computeFunnel(byStatus: Record<string, number>) {
  const n = (k: string): number => byStatus[k] || 0;
  const everApplied = n('Applied') + n('Responded') + n('Interview') + n('Offer') + n('Hired') + n('Rejected');
  const everResponded = n('Responded') + n('Interview') + n('Offer') + n('Hired');
  const everInterview = n('Interview') + n('Offer') + n('Hired');
  const everOffer = n('Offer') + n('Hired');
  return {
    everApplied,
    everResponded,
    everInterview,
    everOffer,
    responseRate: pct(everResponded, everApplied),
    interviewRate: pct(everInterview, everApplied),
    offerRate: pct(everOffer, everApplied),
    smallSample: everApplied < 10,
  };
}

// ── Lifetime scanner totals ─────────────────────────────────────────

/** ISO week key ("2026-W27") for a YYYY-MM-DD string; null for bad input. Exported for the year-boundary tests. */
export function isoWeek(dateStr: string): string | null {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - day + 3); // nearest Thursday decides the ISO year
  const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * Lifetime totals from scan-history.tsv. Malformed rows (no URL in column 0)
 * are skipped rather than crashing — a torn row from an interrupted append
 * must never poison the aggregate. Extra trailing columns (e.g. the
 * fingerprint column, #1597) are ignored.
 *
 * @param content - Raw scan-history.tsv text.
 * @param opts - How many trailing weeks of addedPerWeek to keep.
 */
export function computeScanStats(content: string | null | undefined, { weeks = 8 }: { weeks?: number } = {}) {
  const lines = String(content ?? '').replace(/\r/g, '').split('\n').filter((l) => l.trim());
  const byPortal: Record<string, number> = {}, byStatus: Record<string, number> = {};
  const companies = new Set<string>();
  const weekCounts = new Map<string, number>();
  let totalRecorded = 0, added = 0, firstSeen: string | null = null, lastSeen: string | null = null;
  for (const line of lines) {
    const cols = line.split('\t');
    if (cols[0] === 'url') continue; // header
    if (!/^https?:\/\//.test(cols[0])) continue; // torn/malformed row
    totalRecorded++;
    const [, date, portal, , company, statusRaw] = cols;
    const status = (statusRaw || 'added').trim() || 'added';
    byStatus[status] = (byStatus[status] || 0) + 1;
    if (portal) byPortal[portal] = (byPortal[portal] || 0) + 1;
    if (company) companies.add(company.toLowerCase());
    if (status === 'added') {
      added++;
      const wk = isoWeek(date);
      if (wk) weekCounts.set(wk, (weekCounts.get(wk) || 0) + 1);
    }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      if (!firstSeen || date < firstSeen) firstSeen = date;
      if (!lastSeen || date > lastSeen) lastSeen = date;
    }
  }
  const addedPerWeek = [...weekCounts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .slice(-weeks)
    .map(([week, count]) => ({ week, count }));
  return { totalRecorded, added, byStatus, byPortal, distinctCompanies: companies.size, firstSeen, lastSeen, addedPerWeek };
}

/** Lowercased set of company names that ever appeared in scan-history.tsv. */
export function scanCompanyNames(content: string | null | undefined): string[] {
  const names = new Set<string>();
  for (const line of String(content ?? '').replace(/\r/g, '').split('\n')) {
    const cols = line.split('\t');
    if (!/^https?:\/\//.test(cols[0] || '')) continue;
    const company = (cols[4] || '').trim();
    if (company) names.add(company.toLowerCase());
  }
  return [...names];
}

// ── Portal coverage ─────────────────────────────────────────────────

/**
 * Configured-vs-producing portal coverage.
 *
 * producingPct = share of configured tracked_companies whose name has EVER
 * appeared as a scanned job's company. A low number usually means "no matching
 * openings from that company yet", NOT a broken portal — the --summary label
 * carries the same caveat. Matching is exact-lowercase between portals.yml
 * `name` and the scanner's company string; that undercounts when names differ
 * ("Acme" vs "Acme, Inc."). Documented v1 contract — no silent fuzzy-matching.
 *
 * @param portalsYmlContent - Raw portals.yml text.
 * @param scanStats - Result of computeScanStats (for activePortals).
 * @param producingCompanyNames - From scanCompanyNames().
 * @param healthEvents - Reachability history (source_health_events), oldest first; null when none was ever recorded.
 */
export function computePortalStats(
  portalsYmlContent: string | null | undefined,
  scanStats: { byPortal?: Record<string, number> } | null,
  producingCompanyNames: string[] = [],
  healthEvents: readonly Pick<HealthRecord, 'company' | 'status'>[] | null = null,
) {
  let cfg: { tracked_companies?: unknown; job_boards?: unknown; portal_health_threshold?: unknown };
  try {
    cfg = (yaml.load(String(portalsYmlContent ?? '')) || {}) as typeof cfg;
  } catch {
    return null; // malformed YAML → no portal section rather than a crash
  }
  const companies: { name?: unknown }[] = Array.isArray(cfg.tracked_companies) ? cfg.tracked_companies : [];
  const boards: unknown[] = Array.isArray(cfg.job_boards) ? cfg.job_boards : [];
  const configuredNames = new Set(
    companies.map((c) => String(c?.name || '').toLowerCase()).filter(Boolean),
  );
  const producing = new Set(producingCompanyNames.map((n) => String(n).toLowerCase()));
  let producingCompanies = 0;
  for (const name of configuredNames) if (producing.has(name)) producingCompanies++;

  let persistentlyDead = 0;
  if (healthEvents && healthEvents.length > 0) {
    // Same fold the scanner escalates on: healthy statuses reset the streak,
    // every other status (slug_gone/network/auth/server/unknown) counts.
    const streaks = computeConsecutiveFailures(healthEvents);
    const threshold = Number(cfg.portal_health_threshold) || 3;
    for (const [company, streak] of streaks.entries()) {
      if (streak >= threshold && configuredNames.has(String(company).toLowerCase())) {
        persistentlyDead++;
      }
    }
  }

  return {
    configuredCompanies: companies.length,
    configuredBoards: boards.length,
    activePortals: Object.keys(scanStats?.byPortal || {}).length,
    producingCompanies,
    producingPct: pct(producingCompanies, configuredNames.size),
    persistentlyDead,
  };
}

// ── Follow-up compliance ────────────────────────────────────────────

/**
 * Follow-up compliance from follow-ups.md (same table shape followup-cadence
 * parses: | num | appNum | date | company | role | channel | contact | notes |).
 * appliedWithoutFollowup counts tracker rows currently in Applied with zero
 * logged follow-ups — the rows the followup mode would flag as aging silently.
 *
 * @param followupsContent - Raw follow-ups.md text.
 * @param trackerByNum - From trackerStatusByNum().
 */
export function computeFollowupStats(followupsContent: string | null | undefined, trackerByNum: Map<number, string>) {
  const byApp = new Map<number, number>();
  let totalFollowups = 0;
  for (const line of String(followupsContent ?? '').replace(/\r/g, '').split('\n')) {
    if (!line.startsWith('|')) continue;
    const parts = line.split('|').map((s) => s.trim());
    if (parts.length < 8) continue;
    const num = parseInt(parts[1], 10);
    const appNum = parseInt(parts[2], 10);
    if (Number.isNaN(num) || Number.isNaN(appNum)) continue; // header/separator
    totalFollowups++;
    byApp.set(appNum, (byApp.get(appNum) || 0) + 1);
  }
  let appliedWithoutFollowup = 0;
  for (const [num, status] of trackerByNum) {
    if (status === 'Applied' && !byApp.has(num)) appliedWithoutFollowup++;
  }
  return {
    totalFollowups,
    appsWithFollowups: byApp.size,
    appliedWithoutFollowup,
    avgPerApp: byApp.size > 0 ? round1(totalFollowups / byApp.size) : 0,
  };
}

/**
 * Schema check for follow-ups.md, so a malformed table is distinguishable from
 * an empty one (#2971).
 *
 * computeFollowupStats() above and followup-cadence.ts's parseTrackerContent()
 * both read this table POSITIONALLY, in the shape modes/followup.md documents:
 * `| num | appNum | date | company | role | channel | contact | notes |`. Both
 * skip any row where parts[1] or parts[2] fails parseInt. A table written with a
 * different column order is therefore dropped row by row and reports as ZERO
 * follow-ups in both tools — indistinguishable from a file where nothing has
 * been logged yet, with no error and no warning. This returns the counts needed
 * to tell those two cases apart; verify-pipeline.mjs turns them into output.
 *
 * Reports rather than throws: it is a diagnostic, and the consumers must keep
 * degrading gracefully on a bad file rather than crashing a stats run.
 *
 * @param followupsContent - Raw follow-ups.md text, or null when absent.
 * @returns `unparsedLines` holds 1-based line numbers of data rows the consumers will skip.
 */
export function checkFollowupsSchema(followupsContent: string | null | undefined): {
  present: boolean; sawSeparator: boolean; pipeLines: number; dataRows: number; parsed: number; unparsedLines: number[];
} {
  const empty = { present: false, sawSeparator: false, pipeLines: 0, dataRows: 0, parsed: 0, unparsedLines: [] as number[] };
  if (followupsContent == null) return empty;
  const lines = String(followupsContent).replace(/\r/g, '').split('\n');
  // A Markdown table's delimiter row is the boundary: everything before it is
  // the header (whose cells never parse as ints), everything after is data.
  const SEPARATOR_RE = /^\|[\s|:-]+\|?\s*$/;
  let sawSeparator = false;
  let pipeLines = 0;
  let dataRows = 0;
  let parsed = 0;
  const unparsedLines: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('|')) continue; // followup-seed.ts's "- next #N" pins live outside the table
    pipeLines++;
    if (SEPARATOR_RE.test(line)) { sawSeparator = true; continue; }
    if (!sawSeparator) continue; // header row, or a table missing its delimiter entirely
    dataRows++;
    const parts = line.split('|').map((s) => s.trim());
    // Mirrors both consumers' guard exactly; if it diverges, this check stops
    // predicting what they will actually do with the file.
    const readable = parts.length >= 8
      && !Number.isNaN(parseInt(parts[1], 10))
      && !Number.isNaN(parseInt(parts[2], 10));
    if (readable) parsed++;
    else unparsedLines.push(i + 1);
  }
  return { present: true, sawSeparator, pipeLines, dataRows, parsed, unparsedLines };
}

// ── Scan-run trends ─────────────────────────────────────────────────

/**
 * Aggregate the scan_runs table (one row per non-dry scan, written by scan.ts).
 *
 * Rows whose timestamp is not an ISO date are skipped; failed runs count in
 * totalRuns/failedRuns but are excluded from averages so an aborted run doesn't
 * drag the trend down.
 *
 * @returns null when no run was ever recorded.
 */
export function computeRunStats(runs: readonly ScanRunRow[] | null | undefined) {
  const rows = (runs ?? [])
    .filter((r) => /^\d{4}-\d{2}-\d{2}/.test(r.timestamp || ''))
    .map((r) => ({
      date: r.timestamp.slice(0, 10),
      status: r.status,
      found: r.found,
      filtered:
        r.filtered_title + r.filtered_tier + r.filtered_location + r.filtered_posting_age + r.filtered_salary
        + r.filtered_content + r.filtered_cooldown + r.filtered_blacklist + r.filtered_visa
        + r.filtered_posted_date + r.filtered_country_eligibility,
      newAdded: r.new_added,
    }));
  if (rows.length === 0) return null;
  // Inclusion by 'completed', not exclusion by known failure names: any
  // status a future scan.ts writes is excluded from trend averages until
  // this aggregator learns what it means.
  const completed = rows.filter((r) => r.status === 'completed');
  type Row = (typeof rows)[number];
  const sum = (arr: Row[], k: 'found' | 'filtered' | 'newAdded'): number => arr.reduce((a, r) => a + r[k], 0);
  return {
    totalRuns: rows.length,
    failedRuns: rows.length - completed.length,
    lastRunDate: rows.map((r) => r.date).sort().at(-1),
    avgFoundPerRun: completed.length ? round1(sum(completed, 'found') / completed.length) : 0,
    avgNewPerRun: completed.length ? round1(sum(completed, 'newAdded') / completed.length) : 0,
    filterRemovalPct: pct(sum(completed, 'filtered'), sum(completed, 'found')),
  };
}

// ── Assembler + CLI ─────────────────────────────────────────────────

export interface StatsSources {
  /** Tracker table text; undefined reads it from the database, null means "no data" (tests). */
  appsText?: string | null;
  scanHistoryFile?: string;
  followupsFile?: string;
  portalsFile?: string;
  /**
   * Scan runs / health history. `undefined` (default) reads the scan db the
   * scanner writes to; `null` means "no data" (cold fixtures); an array is used
   * as given (tests).
   */
  scanRuns?: readonly ScanRunRow[] | null;
  healthEvents?: readonly HealthRecord[] | null;
}

/** Reads scan_runs + source_health_events from the lane-derived scan db; empty tables read as null. */
async function readOperationalStats(): Promise<{ runs: ScanRunRow[] | null; health: HealthRecord[] | null; scanHistoryText: string | null }> {
  const db = new DbDriver(runtimeDatabaseTarget());
  try {
    const [runs, health, scanHistory] = await Promise.all([
      listScanRunsAsync(db),
      loadHealthEventsAsync(db),
      readScanHistoryTextAsync(db),
    ]);
    return {
      runs: runs.length ? runs : null,
      health: health.length ? health : null,
      scanHistoryText: scanHistory.count > 0 ? scanHistory.text : null,
    };
  } finally {
    await db.close();
  }
}

/**
 * Assemble the full stats contract. Every section is null when its source
 * is missing; metadata.sources records what was found.
 */
export async function computeAllStats({
  appsText,
  scanHistoryFile = SCAN_HISTORY_FILE,
  followupsFile = FOLLOWUPS_FILE,
  portalsFile = PORTALS_FILE,
  scanRuns,
  healthEvents,
}: StatsSources = {}) {
  const read = (f: string): string | null => (existsSync(f) ? readFileSync(f, 'utf-8') : null);
  // Application facts come from the database (rendered as the tracker table); an explicit text overrides it (tests).
  const apps = appsText !== undefined ? appsText : null;
  // The default scan history comes from the canonical PostgreSQL scan_history table.
  // (see lib/scan-history-store.mjs); an explicit override — tests point
  // scanHistoryFile at a deliberately-missing fixture — is still read as a
  // plain file so existing "cold/no-scan-data" test coverage is unaffected.
    const operational = scanHistoryFile === SCAN_HISTORY_FILE || scanRuns === undefined || healthEvents === undefined
    ? await readOperationalStats()
    : { runs: null, health: null, scanHistoryText: null };
  const scanHistRaw = scanHistoryFile === SCAN_HISTORY_FILE ? operational.scanHistoryText : read(scanHistoryFile);
  const scanHist = scanHistRaw && scanHistRaw.split('\n').filter(Boolean).length > 1 ? scanHistRaw : null;
  const fups = read(followupsFile);
  const portals = read(portalsFile);
  const runs = scanRuns === undefined ? operational.runs : scanRuns;
  const portalHealth = healthEvents === undefined ? operational.health : healthEvents;
  const trackerBase = apps ? computeTrackerStats(apps) : null;
  const scan = scanHist ? computeScanStats(scanHist) : null;

  // Cold-classification wiring (#2123): activeApps is purely status-based and
  // stays untouched for backward compatibility. activeAppsLive subtracts rows
  // followup-cadence.ts's own cadence math independently classifies 'cold'
  // (Applied, zero response after applied_max_followups follow-ups) — the more
  // honest "still worth expecting a reply from" figure. No follow-up data
  // (`fups` null) means no cold rows can be identified, so activeAppsLive
  // simply equals activeApps.
  // trackerBase is null exactly when `apps` is, so the live/cold fields are always present on a non-null tracker.
  let tracker: (NonNullable<typeof trackerBase> & { activeAppsLive: number; activeAppsCold: number }) | null = null;
  if (trackerBase && apps) {
    const coldNums = computeColdAppNums(apps, fups);
    let activeAppsCold = 0;
    if (coldNums.size > 0) {
      const byNum = trackerStatusByNum(apps);
      for (const [num, status] of byNum) {
        if (ACTIVE_STATUSES.has(status) && coldNums.has(num)) activeAppsCold++;
      }
    }
    tracker = {
      ...trackerBase,
      activeAppsLive: trackerBase.activeApps - activeAppsCold,
      activeAppsCold,
    };
  }

  return {
    metadata: {
      generatedAt: systemToday(),
      sources: {
        tracker: !!apps,
        scanHistory: !!scanHist,
        followups: !!fups,
        portals: !!portals,
        scanRuns: !!runs && runs.length > 0,
        portalHealth: !!portalHealth && portalHealth.length > 0,
      },
    },
    tracker,
    funnel: tracker ? computeFunnel(tracker.byStatus) : null,
    scan,
    portals: portals ? computePortalStats(portals, scan, scanHist ? scanCompanyNames(scanHist) : [], portalHealth) : null,
    followups: fups && apps ? computeFollowupStats(fups, trackerStatusByNum(apps)) : null,
    runs: runs && runs.length > 0 ? computeRunStats(runs) : null,
  };
}

/** Human-readable table. pdfPct/reportPct are JSON-only by design — no job-search decision follows from them. */
function printSummary(stats: Awaited<ReturnType<typeof computeAllStats>>): void {
  const line = '━'.repeat(45);
  console.log(`\n${line}`);
  console.log(`Pipeline Stats — ${stats.metadata.generatedAt}`);
  console.log(line);
  const t = stats.tracker;
  if (t) {
    const fit = t.avgScore != null
      ? ` | avg fit ${t.avgScore}/5${t.avgScoreApplied != null ? ` (pursued roles ${t.avgScoreApplied}/5)` : ''} | top ${t.topScore}`
      : '';
    // Only break out live/cold when there's a cold row to report — with no
    // follow-up data (or genuinely zero cold rows) the plain count is exactly
    // as accurate and the parenthetical would be noise.
    const liveInfo = t.activeAppsCold > 0 ? ` (${t.activeAppsLive} live, ${t.activeAppsCold} cold)` : '';
    console.log(`Tracker:    ${t.total} total | ${t.activeApps} active${liveInfo}${fit}`);
    const statusLine = Object.entries(t.byStatus).filter(([, c]) => c > 0).map(([s, c]) => `${s} ${c}`).join(' · ');
    if (statusLine) console.log(`Status:     ${statusLine}`);
  } else {
    console.log('Tracker:    — no data (no applications recorded)');
  }
  const f = stats.funnel;
  if (f) {
    const small = f.smallSample ? ' (small sample — rates indicative only)' : '';
    console.log(`Funnel:     ever applied ${f.everApplied} → responded ${f.everResponded} (${f.responseRate}%) → interview ${f.everInterview} (${f.interviewRate}%) → offer ${f.everOffer} (${f.offerRate}%)${small}`);
  }
  const s = stats.scan;
  if (s) {
    const portalsLine = Object.entries(s.byPortal).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p, c]) => `${p} ${c}`).join(' · ');
    console.log(`Scanner:    ${s.totalRecorded} jobs recorded${s.firstSeen ? ` since ${s.firstSeen}` : ''} | ${s.added} added | ${s.distinctCompanies} companies${portalsLine ? ` | ${portalsLine}` : ''}`);
  } else {
    console.log('Scanner:    — no data (data/scan-history.tsv missing)');
  }
  const p = stats.portals;
  if (p) {
    const deadPart = p.persistentlyDead > 0 ? ` | 🚨 ${p.persistentlyDead} persistently dead (run verify-portals.mjs)` : '';
    console.log(`Portals:    ${p.configuredCompanies} companies + ${p.configuredBoards} boards configured | ${p.producingCompanies} have produced a match (${p.producingPct}%)${deadPart} — low ≠ broken, may just be no openings`);
  } else {
    console.log('Portals:    — no data (portals.yml missing)');
  }
  const fu = stats.followups;
  if (fu) {
    console.log(`Follow-ups: ${fu.totalFollowups} sent across ${fu.appsWithFollowups} apps | ${fu.appliedWithoutFollowup} Applied apps with none | avg ${fu.avgPerApp}/app`);
  } else {
    console.log('Follow-ups: — no data (data/follow-ups.md missing)');
  }
  const r = stats.runs;
  if (r) {
    const failed = r.failedRuns > 0 ? ` | ${r.failedRuns} failed` : '';
    console.log(`Runs:       ${r.totalRuns} recorded (last ${r.lastRunDate})${failed} | avg ${r.avgFoundPerRun} found / ${r.avgNewPerRun} new per run | filters remove ${r.filterRemovalPct}%`);
  } else {
    console.log('Runs:       — no data (no scan run recorded yet; the next scan records one)');
  }
  console.log('');
}

// ── CLI flags + help ────────────────────────────────────────────────

const KNOWN_FLAGS = ['--summary', '--help', '-h'];

const USAGE = `Usage:
  node src/analytics/stats.ts             # full JSON stats to stdout
  node src/analytics/stats.ts --summary   # human-readable table
  node src/analytics/stats.ts --help|-h   # print this usage block and exit`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);

  validateFlags(args, KNOWN_FLAGS, USAGE);

  const stats = await computeAllStats({ appsText: await readTrackerText() });
  if (args.includes('--summary')) printSummary(stats);
  else console.log(JSON.stringify(stats, null, 2));
}
