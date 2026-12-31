// lib/read/applications.ts — the canonical read boundary for application facts (Taiga SCOPE Task #839, Story #836, Issue #834).
// PostgreSQL `applications` is the ONLY operational source; data/applications.md is an export-only view and is never read here.
// Every product/runtime reader (web via GET /applications, scan dedup, CLI tools) goes through this module. Read-only.

export type ApplicationItem = {
  /** Tracker number (`applications.id`) as a string, the shape the web already renders. */
  n: string;
  date: string;
  company: string;
  /** Intermediary channel (#1596): agency/recruiter firm, "" when none was recorded. */
  via: string;
  role: string;
  score: string;
  status: string;
  pdf: string;
  report: string;
  notes: string;
  url: string | null;
};

type Row = {
  id: number; date: string; company: string; via: string | null; role: string; score: string; status: string;
  pdf: string; report: string; notes: string; url: string | null;
};

const COLUMNS = "id, date, company, via, role, score, status, pdf, report, notes, url";

function toItem(r: Row): ApplicationItem {
  return {
    n: String(r.id), date: r.date, company: r.company, via: r.via ?? "", role: r.role,
    score: r.score, status: r.status, pdf: r.pdf, report: r.report, notes: r.notes, url: r.url,
  };
}

export type KnownApplication = { company: string; role: string; urls: string[] };

const URL_RE = /https?:\/\/[^\s|)]+/g;

import type { DbDriver } from "../../db/driver.ts";

/** Async runtime reader used by PostgreSQL-capable services. */
export async function listApplicationsAsync(db: DbDriver): Promise<ApplicationItem[]> {
  return (await db.query<Row>(`SELECT ${COLUMNS} FROM applications ORDER BY pos`)).map(toItem);
}
export async function getApplicationAsync(db: DbDriver, id: number): Promise<ApplicationItem | null> {
  const row = (await db.query<Row>(`SELECT ${COLUMNS} FROM applications WHERE id = ?`, [id]))[0];
  return row ? toItem(row) : null;
}
export async function listKnownApplicationsAsync(db: DbDriver): Promise<KnownApplication[]> {
  const rows = await db.query<{ company: string; role: string; url: string | null; applylink: string | null; report: string; notes: string }>(
    "SELECT company, role, url, applylink, report, notes FROM applications",
  );
  return rows.map((r) => ({ company: r.company, role: r.role, urls: [...new Set([r.url, r.applylink, r.report, r.notes].filter(Boolean).flatMap((cell) => String(cell).match(URL_RE) ?? []))] }));
}
