// One page of the Inbox triage list: filters, order, counts and facet options over ALL pending postings.
import type { InboxJob } from "./scope.ts";
import { daysSince, seniorityFromTitle, sourceFromUrl, SENIORITY_ORDER, type Seniority } from "./inbox.ts";
import { providerLabel, sortInboxRows, type InboxSort } from "./inbox-table.ts";

export type InboxQuery = {
  within: number | null;
  sources: string[];
  seniorities: Seniority[];
  location: string;
  keyword: string;
  minMatch: number | null;
  sort: InboxSort;
  hidden: string[];
  limit: number;
};

export type InboxView = { rows: InboxJob[]; matches: number; total: number; availSources: string[]; availSeniorities: Seniority[] };

export function viewInbox(inbox: readonly InboxJob[], q: InboxQuery, now: number): InboxView {
  const hidden = new Set(q.hidden);
  const seen = new Set<string>();
  const open = inbox.filter((j) => !j.done && !hidden.has(j.url) && !seen.has(j.url) && !!seen.add(j.url));
  const enriched = open.map((job) => ({ job, source: sourceFromUrl(job.url), seniority: seniorityFromTitle(job.role) }));
  const location = q.location.trim().toLowerCase();
  const keyword = q.keyword.trim().toLowerCase();
  const matching = enriched.filter(({ job, source, seniority }) => {
    const age = daysSince(job.postedAt, now);
    if (q.within != null && (age == null || age > q.within)) return false;
    if (q.sources.length && (!source || !q.sources.includes(source))) return false;
    if (q.seniorities.length && (!seniority || !q.seniorities.includes(seniority))) return false;
    if (q.minMatch != null && (job.fit?.matchPercent ?? -1) < q.minMatch) return false;
    if (location && !(job.location || "").toLowerCase().includes(location)) return false;
    return !keyword || `${job.company} ${job.role}`.toLowerCase().includes(keyword);
  });
  const ordered = sortInboxRows(matching, ({ job }) => ({ company: job.company, role: job.role, location: job.location, postedAt: job.postedAt, score: job.fit?.matchPercent, source: providerLabel(job.provider) }), q.sort);
  return {
    rows: ordered.slice(0, q.limit).map((e) => e.job),
    matches: ordered.length,
    total: open.length,
    availSources: [...new Set(enriched.flatMap((e) => e.source ?? []))],
    availSeniorities: SENIORITY_ORDER.filter((s) => enriched.some((e) => e.seniority === s)),
  };
}
