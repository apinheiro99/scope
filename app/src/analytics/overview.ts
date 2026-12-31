// overview.ts — the numbers of the Analytics screen: what arrived in the period and what the owner did with it.
// Every figure is a SQL aggregate over postings first seen in the period; no posting row leaves the database.
import type { DbDriver } from "../db/driver.ts";
import { readMatchBlock, type MatchBlock } from "./match-block.ts";

export const PERIOD_DAYS = [7, 30, 90] as const;
export type PeriodDays = (typeof PERIOD_DAYS)[number];
export const periodDays = (value: unknown): PeriodDays | null =>
  value === undefined ? 30 : (PERIOD_DAYS as readonly unknown[]).includes(value) ? (value as PeriodDays) : null;

const DAY_MS = 86_400_000;
const NAMED_SOURCES = 4;
const TOP = 10;

export interface Count { label: string; count: number }
export interface Analytics {
  days: PeriodDays;
  total: number;
  open: number;
  sources: string[];
  daily: { day: string; counts: number[] }[];
  match: MatchBlock;
  companies: Count[];
  titles: Count[];
  locations: Count[];
  age: Count[];
  applications: Count[];
}

/** The latest non-empty value of one fact column. */
const latest = (column: string) => `(array_agg(f.${column} ORDER BY f.id DESC) FILTER (WHERE f.${column} <> ''))[1]`;

type TopKind = "company" | "title" | "location";

/** The most frequent companies, titles and locations, grouped without regard to case. The facts are read once. */
function tops(db: DbDriver, since: string): Promise<(Count & { kind: TopKind })[]> {
  return db.query<Count & { kind: TopKind }>(
    `WITH fresh AS (SELECT id, company_id, title FROM postings WHERE created_at >= ?),
          facts AS (SELECT f.posting_id, ${latest("company_name")} AS company, ${latest("title")} AS title, ${latest("location")} AS location
                      FROM posting_facts f JOIN fresh ON fresh.id = f.posting_id GROUP BY f.posting_id),
          named AS (SELECT v.kind, btrim(v.value) AS value
                      FROM fresh p
                      LEFT JOIN facts ON facts.posting_id = p.id
                      LEFT JOIN companies c ON c.id = p.company_id
                     CROSS JOIN LATERAL (VALUES ('company', COALESCE(c.name, facts.company)), ('title', COALESCE(NULLIF(p.title, ''), facts.title)), ('location', facts.location)) AS v(kind, value)),
          ranked AS (SELECT kind, MIN(value) AS label, COUNT(*) AS count, ROW_NUMBER() OVER (PARTITION BY kind ORDER BY COUNT(*) DESC, MIN(value)) AS position
                       FROM named WHERE value <> '' GROUP BY kind, lower(value))
     SELECT kind, label, count FROM ranked WHERE position <= ${TOP} ORDER BY kind, position`,
    [since],
  );
}

export async function readAnalytics(db: DbDriver, days: PeriodDays, nowMs: number): Promise<Analytics> {
  // Whole UTC days, today included.
  const first = Math.floor(nowMs / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;
  const since = new Date(first).toISOString();
  const now = new Date(nowMs).toISOString();

  const [bySource, age, match, topValues, applications] = await Promise.all([
    db.query<{ day: string; source: string; n: number }>(
      `SELECT to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COALESCE(s.provider, 'unknown') AS source, COUNT(*) AS n
         FROM postings p
         LEFT JOIN (SELECT DISTINCT ON (posting_id) posting_id, provider FROM posting_sources ORDER BY posting_id, first_seen_at, id) s ON s.posting_id = p.id
        WHERE p.created_at >= ?
        GROUP BY 1, 2`,
      [since],
    ),
    db.query<{ bucket: number; n: number }>(
      `SELECT CASE WHEN posted_at IS NULL THEN 4
                   WHEN posted_at >= CAST(? AS timestamptz) - interval '1 day' THEN 0
                   WHEN posted_at >= CAST(? AS timestamptz) - interval '7 days' THEN 1
                   WHEN posted_at >= CAST(? AS timestamptz) - interval '30 days' THEN 2
                   ELSE 3 END AS bucket, COUNT(*) AS n
         FROM postings WHERE created_at >= ? AND queue_state <> 'expired' GROUP BY 1`,
      [now, now, now, since],
    ),
    readMatchBlock(db, since),
    tops(db, since),
    db.query<Count>(`SELECT status AS label, COUNT(*) AS count FROM applications WHERE date >= ? GROUP BY status ORDER BY COUNT(*) DESC, status`, [since.slice(0, 10)]),
  ]);

  const perSource = new Map<string, number>();
  for (const r of bySource) perSource.set(r.source, (perSource.get(r.source) ?? 0) + Number(r.n));
  const named = [...perSource].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, NAMED_SOURCES).map(([name]) => name);
  const sources = perSource.size > named.length ? [...named, "Other"] : named;

  const daily = Array.from({ length: days }, (_, i) => ({ day: new Date(first + i * DAY_MS).toISOString().slice(0, 10), counts: sources.map(() => 0) }));
  const dayIndex = new Map(daily.map((d, i) => [d.day, i]));
  for (const r of bySource) {
    const row = daily[dayIndex.get(r.day) ?? -1];
    if (!row) continue;
    const i = named.indexOf(r.source);
    row.counts[i === -1 ? named.length : i] += Number(r.n);
  }

  const ageCounts = ["Under 1 day", "1–7 days", "8–30 days", "Over 30 days", "Date unknown"].map((label, bucket) => ({ label, count: Number(age.find((r) => Number(r.bucket) === bucket)?.n ?? 0) }));
  const counted = (rows: Count[]) => rows.map((r) => ({ label: r.label, count: Number(r.count) }));

  const topOf = (kind: TopKind) => counted(topValues.filter((r) => r.kind === kind).map(({ label, count }) => ({ label, count })));

  return {
    days,
    total: [...perSource.values()].reduce((a, b) => a + b, 0),
    open: ageCounts.reduce((a, b) => a + b.count, 0),
    sources,
    daily,
    match,
    companies: topOf("company"),
    titles: topOf("title"),
    locations: topOf("location"),
    age: ageCounts,
    applications: counted(applications),
  };
}
