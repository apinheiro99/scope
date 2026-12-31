// whats-new.ts — the matches of the last days: offers of the scan history from companies not yet evaluated, posted in the
// window (found in it when the posting has no date) and already scored against the active resume.
import type { DbDriver } from "../db/driver.ts";
import { loadRankingItemsAsync } from "../lib/read/ranking.ts";
// @ts-expect-error -- parse.mjs is a legacy module without type declarations
import { normalizeTextKey } from "../tracker/parse.mjs";

const DAY_MS = 86_400_000;
const RECENT_CAP = 24;
export const FRESH_DAYS = 7;

interface HistoryRow { url: string; first_seen: string | Date; portal: string; title: string; company: string; status: string; location: string; posted_at: string }

const isoDay = (v: string | Date): string => (Number.isFinite(Date.parse(String(v))) ? new Date(v).toISOString().slice(0, 10) : "");

export async function readWhatsNew(db: DbDriver, days: number, evaluatedCompanies: string[], now = Date.now()) {
  const evaluated = new Set(evaluatedCompanies.map((c) => normalizeTextKey(c, " ")).filter(Boolean));
  const since = isoDay(new Date(now - days * DAY_MS));
  // A job cannot be found before it is posted, so what was posted in the window was also found in it.
  const [rows, ranking] = await Promise.all([
    db.query<HistoryRow>(
      `SELECT url, first_seen, portal, title, company, status, location, posted_at FROM scan_history h
        WHERE first_seen >= ? AND NOT EXISTS (SELECT 1 FROM posting_tombstones t WHERE t.canonical_url = h.url)
        ORDER BY first_seen DESC, id DESC`,
      [since],
    ),
    loadRankingItemsAsync(db),
  ]);
  const percents = new Map(ranking.map((item) => [item.url, item.matchPercent]));
  const toOffer = (row: HistoryRow) => {
    if (!/^https?:\/\//i.test(row.url) || /skipped|expired/i.test(row.status)) return null;
    if (row.company && evaluated.has(normalizeTextKey(row.company, " "))) return null;
    const postedAt = /^\d{4}-\d{2}-\d{2}/.test(row.posted_at) ? row.posted_at.slice(0, 10) : "";
    const day = postedAt || isoDay(row.first_seen);
    const matchPercent = percents.get(row.url) ?? null;
    if (day < since || matchPercent === null) return null;
    return {
      day,
      offer: {
        url: row.url,
        company: row.company.trim(),
        title: row.title.trim(),
        location: row.location.trim(),
        postedAt,
        postedHint: postedAt ? undefined : `found ${day}`,
        ats: row.portal.replace(/-full$/, "").trim() || "other",
        source: "whats-new",
        matchPercent,
      },
    };
  };
  const byUrl = new Map<string, NonNullable<ReturnType<typeof toOffer>>>();
  for (const row of rows) {
    const found = byUrl.has(row.url) ? null : toOffer(row);
    if (found) byUrl.set(row.url, found);
  }
  /** Newest posting first; the sort is stable, so equal days keep the latest found first. */
  const offers = [...byUrl.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, RECENT_CAP).map((found) => found.offer);
  return { offers, count: offers.length };
}
