// src/scan-run-store.ts — persistence for the scanner's run counters
// (`scan_runs`) and per-company reachability history (`source_health_events`),
// replacing data/scan-runs.tsv and data/portal-health.tsv (Taiga SCOPE Story
// #73 / Task #80, ADR-0032/ADR-0038). Both tables are append-only: this module
// never updates or deletes a row, matching the files it replaces. Synchronous

/** Counters for one scan run, in the camelCase shape scan.mjs builds them in. */
export interface ScanRunSummary {
  timestamp: string;
  /** 'completed' for a finished run, 'failed' for one that died after the sweep started. */
  status?: string;
  companies: number;
  boards: number;
  found: number;
  filteredTitle: number;
  filteredTier: number;
  filteredLocation: number;
  filteredPostingAge: number;
  filteredSalary: number;
  filteredContent: number;
  filteredCooldown: number;
  dupes: number;
  newAdded: number;
  errors: number;
  filteredBlacklist?: number;
  filteredVisa?: number;
  filteredPostedDate?: number;
  filteredCountryEligibility?: number;
}

/** One `scan_runs` row as stored (snake_case, every counter an integer). */
export interface ScanRunRow {
  id: number;
  timestamp: string;
  status: string;
  companies: number;
  boards: number;
  found: number;
  filtered_title: number;
  filtered_tier: number;
  filtered_location: number;
  filtered_posting_age: number;
  filtered_salary: number;
  filtered_content: number;
  filtered_cooldown: number;
  dupes: number;
  new_added: number;
  errors: number;
  filtered_blacklist: number;
  filtered_visa: number;
  filtered_posted_date: number;
  filtered_country_eligibility: number;
}

/** One reachability observation for a scanned company/board. */
export interface HealthRecord {
  timestamp: string;
  company: string;
  status: string;
}

/**
 * Consecutive-failure streak per company, folded over the health history in
 * order. Healthy statuses reset the streak; every other status counts toward
 * it. Inverted (rather than listing failure statuses) so a newer error kind
 * (auth/server/unknown) can never silently fall outside the streak again.
 * 'empty' is deliberately healthy: a live board with 0 jobs is reachable.
 * The single definition used by the scanner (escalation) and by stats
 * (persistently-dead count) — they must never disagree.
 */
export function computeConsecutiveFailures(history: readonly Pick<HealthRecord, "company" | "status">[]): Map<string, number> {
  const streaks = new Map<string, number>();
  for (const r of history) {
    if (r.status === "reachable" || r.status === "empty") {
      streaks.set(r.company, 0);
    } else {
      streaks.set(r.company, (streaks.get(r.company) || 0) + 1);
    }
  }
  return streaks;
}

import type { DbDriver } from "./db/driver.ts";

export async function listScanRunsAsync(db: DbDriver): Promise<ScanRunRow[]> {
  return db.query<ScanRunRow>("SELECT * FROM scan_runs ORDER BY id");
}

export async function appendScanRunAsync(db: DbDriver, c: ScanRunSummary): Promise<void> {
  await db.exec(
    `INSERT INTO scan_runs (
       timestamp,status,companies,boards,found,filtered_title,filtered_tier,filtered_location,filtered_posting_age,
       filtered_salary,filtered_content,filtered_cooldown,dupes,new_added,errors,filtered_blacklist,filtered_visa,
       filtered_posted_date,filtered_country_eligibility
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [c.timestamp,c.status ?? "completed",c.companies,c.boards,c.found,c.filteredTitle,c.filteredTier,c.filteredLocation,c.filteredPostingAge,
     c.filteredSalary,c.filteredContent,c.filteredCooldown,c.dupes,c.newAdded,c.errors,c.filteredBlacklist ?? 0,c.filteredVisa ?? 0,
     c.filteredPostedDate ?? 0,c.filteredCountryEligibility ?? 0],
  );
}

export async function appendHealthEventsAsync(db: DbDriver, records: readonly HealthRecord[]): Promise<void> {
  if (records.length === 0) return;
  await db.transaction(async (tx) => {
    for (const r of records) await tx.exec("INSERT INTO source_health_events (observed_at,company,status) VALUES(?,?,?)", [r.timestamp,r.company,r.status]);
  });
}

export async function loadHealthEventsAsync(db: DbDriver): Promise<HealthRecord[]> {
  const rows = await db.query<{ observed_at: string; company: string; status: string }>("SELECT observed_at,company,status FROM source_health_events ORDER BY id");
  return rows.map((r) => ({ timestamp:r.observed_at, company:r.company, status:r.status }));
}

export const SCAN_HISTORY_COLUMNS = [
  "url", "first_seen", "portal", "title", "company", "status", "location",
  "fingerprint", "posted_at", "trust_score", "trust_flags", "normalized_company",
] as const;
export type ScanHistoryRow = Partial<Record<(typeof SCAN_HISTORY_COLUMNS)[number], string>>;

export async function readScanHistoryTextAsync(db: DbDriver): Promise<{ text: string; count: number }> {
  const cols = SCAN_HISTORY_COLUMNS.join(", ");
  const rows = await db.query<Record<string, unknown>>(`SELECT ${cols} FROM scan_history ORDER BY id ASC`);
  const legacyCell = (column: (typeof SCAN_HISTORY_COLUMNS)[number], value: unknown): string => {
    if (value == null) return "";
    if (column !== "first_seen") return String(value);
    const raw = value instanceof Date ? value.toISOString() : String(value);
    const day = raw.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    return day ?? raw;
  };
  const lines = rows.map((row) => SCAN_HISTORY_COLUMNS.map((c) => legacyCell(c, row[c])).join("\t"));
  return { text: `${SCAN_HISTORY_COLUMNS.join("\t")}\n${lines.length ? `${lines.join("\n")}\n` : ""}`, count: rows.length };
}

export async function appendScanHistoryRowsAsync(db: DbDriver, rows: readonly ScanHistoryRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.transaction(async (tx) => {
    for (const row of rows) {
      if (!row.url) throw new Error('appendScanHistoryRowsAsync: row missing required "url"');
      if (!row.first_seen) throw new Error('appendScanHistoryRowsAsync: row missing required "first_seen"');
      await tx.exec(
        `INSERT INTO scan_history(url,first_seen,portal,title,company,status,location,fingerprint,posted_at,trust_score,trust_flags,normalized_company)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        SCAN_HISTORY_COLUMNS.map((c) => row[c] ?? ""),
      );
    }
  });
}
