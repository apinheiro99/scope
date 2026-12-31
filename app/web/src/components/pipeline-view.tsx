"use client";

import { Button, buttonVariants } from "@/components/ui/button";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search, ChevronsUpDown, X, Compass, ArrowRight } from "lucide-react";
import type { Application } from "@/lib/scope";
import type { InboxState } from "@/lib/inbox-source";
import { Badge } from "@/components/ui/badge";
import { CompanyLogo } from "@/components/company-logo";
import { canonStatus, scoreNum, scorePercent, scoreTone, statusDot } from "@/lib/format";
import { InboxTriage } from "@/components/inbox/inbox-triage";
import { humanizeTimestamp } from "@/lib/format-time";
import { RetrievalQueueTable } from "@/components/pipeline/retrieval-queue-table";
import type { RetrievalSummary, RetrievalView } from "@/lib/maintenance";
import type { PipelineScreenView } from "@/lib/screen-views";
import type { SnapshotEnvelope } from "@/lib/screen-snapshot";
import { ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import { Card, PageHeader, Scope, DataTable } from "@/components/scope-ui";
import { cn } from "@/lib/cn";

// INBOX (the triage queue) is the default tab; the rest filter the tracker.
const TABS = [
  "INBOX",
  "ALL",
  "EVALUATED",
  "APPLIED",
  "RESPONDED",
  "INTERVIEW",
  "OFFER",
  "HIRED",
  "REJECTED",
  "DISCARDED",
  "SKIP",
] as const;

// Operational views of the retrieval retry queue (Story #495). Counters and rows come from the API; there is no
// "verified" view because a verified retrieval simply leaves the queue.
const RETRIEVAL_TABS = [
  { tab: "RATE LIMIT", view: "rate_limited" },
  { tab: "UNVERIFIABLE", view: "unverifiable" },
  { tab: "MISMATCH", view: "mismatch" },
  { tab: "EXPIRED", view: "expired" },
] as const satisfies readonly { tab: string; view: RetrievalView }[];
type RetrievalTabName = (typeof RETRIEVAL_TABS)[number]["tab"];
const RETRIEVAL_TAB_NAMES: readonly string[] = RETRIEVAL_TABS.map((t) => t.tab);
type Tab = (typeof TABS)[number] | RetrievalTabName;

/** Story #880: the Pipeline's operational state (retrieval counters, and the rows of the selected retrieval view) is ONE backend snapshot. */
export function PipelineView({ initial }: { initial: SnapshotEnvelope<PipelineScreenView> | null }) {
  const params = useSearchParams();
  const pTab = (params.get("tab") ?? "").toUpperCase();
  const view = RETRIEVAL_TABS.find((t) => t.tab === pTab)?.view;
  return (
    <ScreenSnapshotProvider screen="pipeline" params={view ? { view } : {}} initial={initial}>
      <PipelineViewBody />
    </ScreenSnapshotProvider>
  );
}

const EMPTY_APPS: Application[] = [];
const SORT_KEYS = ["company", "role", "score", "status", "date"] as const;
type SortKey = (typeof SORT_KEYS)[number];
const TRACKER_COLUMNS = SORT_KEYS.map((key) => ({ key, label: key, sortable: true }));

function PipelineViewBody() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  // The rows are the screen snapshot: the page seeds the first frame with the same backend generation the refreshes use.
  const { view: snap, error: snapError, reload: refreshRetrieval } = useScreenSnapshot<PipelineScreenView>();
  const applications: Application[] = snap?.applications ?? EMPTY_APPS;
  const inboxStatus: InboxState = snap ? snap.inboxStatus : snapError ? { state: "unreachable", reason: snapError } : { state: "ok" };
  const snapLoading = !snap && !snapError;

  // The URL is the SINGLE source of truth for tab/min/sort/dir, so the home stat
  // tiles' deep links AND the assistant's filterPipeline/navigate actions drive
  // the table identically (no useState mirror → no desync).
  const pTab = (params.get("tab") ?? "").toUpperCase();
  const tab: Tab = (TABS as readonly string[]).includes(pTab) || RETRIEVAL_TAB_NAMES.includes(pTab) ? (pTab as Tab) : "INBOX";
  const retrievalTab = RETRIEVAL_TABS.find((t) => t.tab === tab) ?? null;
  const pMin = parseFloat(params.get("min") ?? "");
  const minFilter: number | null = Number.isFinite(pMin) ? pMin : null;
  const pSort = params.get("sort") ?? "";
  const sortKey: SortKey = (SORT_KEYS as readonly string[]).includes(pSort) ? (pSort as SortKey) : "score";
  const sort = { key: sortKey, dir: (params.get("dir") === "1" ? 1 : -1) as 1 | -1 };

  // Search stays LOCAL for snappy typing; seeded from the URL and re-synced only
  // when the URL's q changes (i.e. the assistant set it) — never per keystroke.
  const [q, setQ] = useState(params.get("q") ?? "");
  const lastUrlQ = useRef(params.get("q") ?? "");
  useEffect(() => {
    const urlQ = params.get("q") ?? "";
    if (urlQ !== lastUrlQ.current) {
      lastUrlQ.current = urlQ;
      setQ(urlQ);
    }
  }, [params]);

  const setParams = useCallback(
    (updates: Record<string, string | number | null>) => {
      const sp = new URLSearchParams(params.toString());
      for (const [k, v] of Object.entries(updates)) {
        if (v == null || v === "") sp.delete(k);
        else sp.set(k, String(v));
      }
      const qs = sp.toString();
      router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
    },
    [params, router, pathname],
  );

  const inboxPending = snap?.inboxPending ?? 0;

  const inboxUnavailable = inboxStatus.state === "unreachable" || inboxStatus.state === "error";

  // Rate Limit counters: from the API, refreshed on a timer and after every action; never computed here.
  const retrieval: RetrievalSummary | null = snap?.retrieval ?? null;
  // RATE LIMIT and UNVERIFIABLE are always there; MISMATCH and EXPIRED appear when their action keeps postings or when
  // something is actually held there (a refused delete), so a held posting is never invisible.
  const visibleRetrievalTabs = RETRIEVAL_TABS.filter((t) => {
    if (!retrieval) return t.view === "rate_limited" || t.view === "unverifiable" || t.tab === tab;
    const count = retrieval.counters[t.view];
    if (t.view === "mismatch") return count > 0 || retrieval.mismatchAction === "keep" || t.tab === tab;
    if (t.view === "expired") return count > 0 || t.tab === tab;
    return true;
  });

  const filtered = useMemo(() => {
    if (tab === "INBOX" || retrievalTab) return [];
    let rows = applications;
    if (tab !== "ALL") rows = rows.filter((r) => canonStatus(r.status).includes(tab));
    if (minFilter != null) {
      rows = rows.filter((r) => {
        const n = scoreNum(r.score);
        return !Number.isNaN(n) && n >= minFilter;
      });
    }
    if (q.trim()) {
      const needle = q.toLowerCase();
      rows = rows.filter((r) => `${r.company} ${r.role}`.toLowerCase().includes(needle));
    }
    return [...rows].sort((a, b) => {
      if (sort.key === "score") {
        const an = scoreNum(a.score);
        const bn = scoreNum(b.score);
        const av = Number.isNaN(an) ? -Infinity : an;
        const bv = Number.isNaN(bn) ? -Infinity : bn;
        return (av - bv) * sort.dir;
      }
      return (a[sort.key] || "").localeCompare(b[sort.key] || "") * sort.dir;
    });
  }, [applications, tab, retrievalTab, q, sort, minFilter]);

  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader
        tone={inboxUnavailable ? "attention" : "ok"}
        title={
          snapLoading ? (
            <span data-testid="pipeline-loading">Loading…</span>
          ) : inboxUnavailable ? (
            <span data-testid="inbox-unavailable">inbox unavailable · {applications.length} tracked</span>
          ) : (
            <>{inboxPending.toLocaleString()} in inbox · {applications.length} tracked</>
          )
        }
      />

      {/* the tracker has its own search; the inbox brings its own facet filters */}
      {tab !== "INBOX" && !retrievalTab && (
        <div className="relative mt-6 w-64 max-w-full">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search company or role…"
            className="w-full rounded-md border border-border py-2 pl-9 pr-3 text-sm outline-none transition-colors placeholder:text-faint focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40"
          />
        </div>
      )}

      {/* tabs */}
      <div className={cn("flex overflow-x-auto border-b border-border pb-px", tab === "INBOX" ? "mt-6" : "mt-4")}>
        {TABS.map((t) => {
          const count =
            t === "INBOX"
              ? inboxPending
              : t === "ALL"
                ? applications.length
                : applications.filter((r) => canonStatus(r.status).includes(t)).length;
          return (
            <button
              key={t}
              onClick={() => setParams({ tab: t === "INBOX" ? null : t })}
              className={cn(
                "-mb-px inline-flex flex-1 flex-col items-center justify-center gap-0.5 whitespace-nowrap border-b-2 px-2 py-2 text-xs font-medium leading-tight transition-colors max-sm:min-h-[44px]",
                tab === t
                  ? "border-brand text-foreground"
                  : "border-transparent text-muted hover:text-foreground",
              )}
            >
              <span>{t}</span>
              <span className="text-faint tabular-nums">{count}</span>
            </button>
          );
        })}
        {visibleRetrievalTabs.map(({ tab: t, view }) => (
          <button
            key={t}
            onClick={() => setParams({ tab: t })}
            className={cn(
              "-mb-px inline-flex flex-1 flex-col items-center justify-center gap-0.5 whitespace-nowrap border-b-2 px-2 py-2 text-xs font-medium leading-tight transition-colors max-sm:min-h-[44px]",
              tab === t ? "border-brand text-foreground" : "border-transparent text-muted hover:text-foreground",
            )}
          >
            <span>{t}</span>
            <span className="text-faint tabular-nums" data-testid={`tab-count-${view}`}>{retrieval ? retrieval.counters[view] : "…"}</span>
          </button>
        ))}
      </div>

      {tab !== "INBOX" && !retrievalTab && minFilter != null && (
        <div className="mt-3 flex items-center gap-2">
          <span className="text-xs text-faint">Filtered:</span>
          <Button
            onClick={() => setParams({ min: null })}
            variant="soft" size="sm"
            title="Clear score filter"
          >
            score ≥ {scorePercent(minFilter)}
            <X className="size-3" />
          </Button>
        </div>
      )}

      {retrievalTab && retrieval && retrieval.revalidation.eligible > 0 ? (
        <p className="mt-3 text-xs text-faint" data-testid="revalidation-line">
          Revalidation: {retrieval.revalidation.eligible} verified postings, {retrieval.revalidation.due} due
          {retrieval.revalidation.nextCheckAt ? ` · next check ${humanizeTimestamp(retrieval.revalidation.nextCheckAt)}` : ""}
        </p>
      ) : null}

      {retrievalTab ? (
        <RetrievalQueueTable view={retrievalTab.view} snapshot={snap?.items ?? null} error={snapError} onChanged={refreshRetrieval} />
      ) : tab === "INBOX" ? (
        /* ── Inbox: the triage surface (Abundance → Triage → Shortlist → Score) ── */
        snap && inboxPending > 0 ? (
          <InboxTriage pending={inboxPending} resumes={snap.resumes} />
        ) : (
          <InboxEmpty count={0} filtered={false} status={inboxStatus} />
        )
      ) : filtered.length > 0 ? (
        /* ── Tracker table ──
           min-w keeps the columns readable: a narrow screen scrolls the table instead of crushing it. */
        <Card className="mt-4 p-0">
          <DataTable
            columns={TRACKER_COLUMNS}
            sort={{ key: sort.key, dir: sort.dir === 1 ? "asc" : "desc" }}
            onSort={(k) => setParams({ sort: k, dir: sort.key === k ? sort.dir * -1 : -1 })}
            tableClassName="min-w-[44rem]"
          >
              {filtered.map((r, i) => (
                <tr key={`${r.n}-${i}`} className="group">
                  <td className="font-medium">
                    <Link href={`/pipeline/${r.n}`} className="flex items-center gap-2.5 transition-colors group-hover:text-brand-text">
                      <CompanyLogo name={r.company} size={20} />
                      {r.company}
                    </Link>
                  </td>
                  <td className="text-muted">
                    <Link href={`/pipeline/${r.n}`}>{r.role}</Link>
                  </td>
                  <td>
                    <Badge tone={scoreTone(r.score)}>{scorePercent(r.score) || "—"}</Badge>
                  </td>
                  <td className="whitespace-nowrap text-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={cn("size-1.5 shrink-0 rounded-full", statusDot(r.status))} />
                      {r.status}
                    </span>
                  </td>
                  <td className="whitespace-nowrap text-faint tabular-nums">{r.date}</td>
                </tr>
              ))}
          </DataTable>
        </Card>
      ) : (
        <Card variant="dashed" className="mt-4 px-6 py-12 text-center">
          <p className="font-display text-lg">No matches</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted">Try a different tab or clear the search.</p>
        </Card>
      )}
    </Scope>
  );
}

// Empty inbox. Self-sufficient for the mainstream user (a primary in-web action),
// honest for devs (the CLI/file path stays, demoted to progressive transparency).
function InboxEmpty({ count, filtered, status }: { count: number; filtered: boolean; status: InboxState }) {
  if (status.state === "unreachable" || status.state === "error") {
    return (
      <Card variant="dashed" data-testid="inbox-unavailable-panel" className="mt-4 px-6 py-12 text-center">
        <p className="font-display text-lg">{status.state === "unreachable" ? "Postings service unreachable" : "Postings could not be read"}</p>
        <p className="mx-auto mt-1 max-w-md text-sm text-muted">This is not an empty inbox: {status.reason}. Reload once the Observability API is running.</p>
      </Card>
    );
  }
  if (filtered) {
    return (
      <Card variant="dashed" className="mt-4 px-6 py-12 text-center">
        <p className="font-display text-lg">No matches</p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted">Clear the search to see the full inbox.</p>
      </Card>
    );
  }
  return (
    <Card className="p-0 dot-bg mt-4 overflow-hidden">
      <div className="flex items-center gap-2 border-b border-foreground/10 px-5 py-3">
        <span className="size-2.5 rounded-full bg-foreground/15" aria-hidden="true" />
        <span className="size-2.5 rounded-full bg-foreground/15" aria-hidden="true" />
        <span className="size-2.5 rounded-full bg-foreground/15" aria-hidden="true" />
        <span className="ml-3 font-mono text-xs tracking-wide text-muted">SCOPE · inbox</span>
      </div>
      <div className="px-6 py-10 text-center">
        <p className="font-display text-lg">
          Your <span className="text-brand-text">inbox</span> is empty.
        </p>
        {count > 0 ? (
          <p className="mx-auto mt-2 max-w-sm text-sm text-muted">Nothing pending right now.</p>
        ) : (
          <>
            <p className="mx-auto mt-2 max-w-sm text-sm text-muted">Find roles that match your CV.</p>
            <Link
              href="/explore?run=1"
              className={buttonVariants({ variant: "primary", className: "mt-5" })}
            >
              <Compass className="size-4" /> Run your first scan <ArrowRight className="size-4" />
            </Link>
            <p className="mx-auto mt-4 max-w-sm text-xs text-muted">
              Prefer the terminal? Run <code className="rounded bg-surface-hover px-1 py-0.5 font-mono">scope scan</code>.
            </p>
          </>
        )}
      </div>
    </Card>
  );
}
