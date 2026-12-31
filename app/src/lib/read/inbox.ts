// The Inbox rows (pending and processed postings with their current fit), composed once from the canonical read models.
import type { DbDriver } from "../../db/driver.ts";
import { listAllPostingsAsync } from "./postings.ts";
import { loadRankingItemsAsync } from "./ranking.ts";

export async function readInboxAsync(db: DbDriver) {
  const [postings, ranking] = await Promise.all([listAllPostingsAsync(db, ["pending", "processed"]), loadRankingItemsAsync(db)]);
  const fits = new Map(ranking.map((i) => [i.url, { matchPercent: i.matchPercent, rankScore: i.rankScore, noScoreReason: i.noScoreReason, scoredAt: i.scoredAt, stale: i.stale }]));
  return postings.flatMap((p) => p.url ? [{ id: p.id, identityConflicts: p.identityConflicts, url: p.url, company: p.company, role: p.title, location: p.location ?? undefined, done: p.state === "processed", postedAt: p.postedAt, provider: p.provider ?? undefined, fit: fits.get(p.url) }] : []);
}
