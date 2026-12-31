"use client";

// Onboarding Console (Taiga SCOPE Task #693, Story #681): the canonical operational surface, rendered from the #690-#692 read
// models only. Nothing here classifies, routes or derives strategy: queue membership, order, status, progress and pool
// counts arrive from the backend and are drawn as delivered. Visual blueprint: /scope/temp/Neon Scope Onboarding Console.png.
import { Select } from "@/components/ui/control";
import Link from "next/link";
import { type LucideIcon, Settings, Search, Database, ListChecks, Share2, ExternalLink } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ScreenFreshness, ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import { companyInitials, monogramHue } from "@/lib/company";
import {
  type QueueSortKey,
  type ObservabilityResult, type OnboardingQueuePage, type OnboardingQueueRow, type QueueKind,
} from "@/lib/observability";
import type { OnboardingView } from "@/lib/screen-views";
import { humanizeTimestamp } from "@/lib/format-time";
import { Card, DataTable, PageHeader } from "@/components/scope-ui";
import { Button } from "@/components/ui/button";
import { ScreenSettings } from "@/components/ui/settings";
import { RetrievalRetryCard } from "@/components/config/retrieval-retry-card";
import { WorkerLimits } from "./worker-limits";
import { Badge } from "@/components/ui/badge";
import { Pill, Section } from "./parts";
import { LaneCatalog } from "./lane-catalog";
import type { LaneCatalogQuery } from "@/lib/observability";

/** Stable local avatar: initials on a deterministic hue; never an external favicon. */
function Avatar({ name }: { name: string }) {
  return (
    <span aria-hidden="true" className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white"
      style={{ background: `hsl(${monogramHue(name)} 55% 38%)` }}>{companyInitials(name)}</span>
  );
}

const ageText = (s: number) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : s < 86_400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86_400)}d`);
/** Company shown as delivered; when the backend has no canonical name, the family/lane identity it sent is shown. */
const companyText = (r: OnboardingQueueRow) => r.company ?? r.identity.family ?? r.identity.lane;
const laneText = (r: OnboardingQueueRow) => (r.identity.family ? `${r.identity.family} / ${r.identity.lane}` : r.identity.lane);
const waitRemainingText = (until: string): string => {
  const ms = Date.parse(until) - Date.now();
  if (!Number.isFinite(ms)) return humanizeTimestamp(until);
  if (ms <= 0) return "due now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60), rem = minutes % 60;
  if (hours < 24) return rem ? `${hours}h ${rem}m` : `${hours}h`;
  const days = Math.floor(hours / 24), h = hours % 24;
  return h ? `${days}d ${h}h` : `${days}d`;
};
const statusCell = (r: OnboardingQueueRow) => <div key="s" className="flex min-w-0 flex-col items-start gap-0.5">
  <Pill status={r.status} />
  {!r.runnable && r.waitReason && <span className="max-w-44 truncate text-[10px] text-dash-muted" title={`${r.waitReason}${r.nextEligibleAt ? ` · until ${r.nextEligibleAt}` : ""}`}>
    {r.waitReason}{r.nextEligibleAt ? ` · ${waitRemainingText(r.nextEligibleAt)}` : ""}
  </span>}
</div>;

function Kpi({ icon: Icon, label, queue, runnable, workers, sub, testid }: { icon: LucideIcon; label: string; queue: number | string; runnable: number | string; workers: string; sub?: string | null; testid: string }) {
  return (
    <Card variant="framed" className="flex items-center gap-3 px-4 py-3" data-testid={testid}>
      <Icon aria-hidden="true" className="h-7 w-7 shrink-0 text-dash-primary" strokeWidth={1.5} />
      <div>
        <div className="text-xs text-dash-muted">{label}</div>
        <div className="text-lg font-semibold leading-tight text-dash-fg" data-testid={`${testid}-value`}>Queue {queue}</div>
        <div className="text-xs text-dash-muted">Runnable {runnable} · Workers {workers}{sub ? ` · ${sub}` : ""}</div>
      </div>
    </Card>
  );
}

const SORTABLE: Record<string, QueueSortKey | undefined> = { company: "company", role: "role", lane: "lane", age: "age", received: "age" };
type Cols = { key: string; label: string; cls?: string }[];

/** The view state of one list (filter, sort, how many rows): it travels in the screen snapshot request, the backend answers the rows. */
export type QueueOpts = { lane?: string; sort?: QueueSortKey; dir?: "asc" | "desc"; limit?: number };
const PAGE_STEP = 50;
const MAX_ROWS = 200;

/** One posting list drawn from the Onboarding snapshot: bounded internal scroll, sticky header, "load more" raises the requested row count. */
function QueueList({ kind, cols, render, empty, page, opts, setOpts }: { kind: QueueKind; cols: Cols; render: (r: OnboardingQueueRow) => ReactNode[]; empty: string; page: ObservabilityResult<OnboardingQueuePage> | null; opts: QueueOpts; setOpts: (o: QueueOpts) => void }) {
  const lane = opts.lane ?? "";
  const sort = opts.sort ? { key: opts.sort, dir: opts.dir ?? "asc" } : null;
  const rows = page?.state === "ok" ? page.data.rows : [];
  const cursor = page?.state === "ok" ? page.data.nextCursor : null;
  const limit = opts.limit ?? PAGE_STEP;
  // Tri-state sort per column: canonical (null) -> asc -> desc -> canonical. Ordering itself is done by the backend.
  function cycleSort(key: QueueSortKey) {
    const next = sort?.key !== key ? { sort: key, dir: "asc" as const } : sort.dir === "asc" ? { sort: key, dir: "desc" as const } : { sort: undefined, dir: undefined };
    setOpts({ ...opts, ...next, limit: PAGE_STEP });
  }
  function loadMore() {
    if (cursor && limit < MAX_ROWS) setOpts({ ...opts, limit: Math.min(MAX_ROWS, limit + PAGE_STEP) });
  }
  if (page === null) return <p className="px-4 py-6 text-xs text-dash-muted">Loading…</p>;
  if (page.state !== "ok") return <p role="alert" className="px-4 py-6 text-xs text-dash-error" data-testid={`${kind}-error`}>Could not load this queue ({page.reason}).</p>;
  return (
    <div className="mt-2">
      <div className="flex items-center gap-2 px-3 pb-1 text-[11px] text-dash-muted" data-testid={`${kind}-controls`}>
        <label className="flex items-center gap-1">Lane
          <Select value={lane} onChange={(e) => setOpts({ ...opts, lane: e.target.value || undefined, limit: PAGE_STEP })} className="px-1 py-0.5" data-testid={`${kind}-lane-filter`}>
            <option value="">All lanes</option>
            {(page.data.facets.lanes.includes(lane) || !lane ? page.data.facets.lanes : [lane, ...page.data.facets.lanes]).map((l) => <option key={l} value={l}>{l}</option>)}
          </Select>
        </label>
        <span data-testid={`${kind}-sort-state`}>{sort ? `Sorted by ${sort.key} ${sort.dir === "asc" ? "↑" : "↓"}` : "Canonical order"}</span>
      </div>
      <DataTable
        density="compact"
        className="max-h-56"
        tableClassName="table-fixed"
        data-testid={`${kind}-table`}
        scrollProps={{ "data-testid": `${kind}-scroll`, onScroll: (e) => { const t = e.currentTarget; if (t.scrollTop + t.clientHeight >= t.scrollHeight - 24) loadMore(); } }}
        columns={cols.map((c) => ({ key: c.key, label: c.label, className: c.cls, sortable: Boolean(SORTABLE[c.key]) }))}
        sort={sort && { key: cols.find((c) => SORTABLE[c.key] === sort.key)?.key ?? "", dir: sort.dir }}
        onSort={(key) => cycleSort(SORTABLE[key]!)}
        empty={<span data-testid={`${kind}-empty`}>{empty}</span>}
      >
        {rows.map((r) => (
          <tr key={r.postingId} data-testid={`${kind}-row-${r.postingId}`}>
            {render(r).map((cell, i) => <td key={cols[i].key} className={`truncate text-dash-fg ${cols[i].cls ?? ""}`}>{cell}</td>)}
          </tr>
        ))}
      </DataTable>
      {cursor && limit < MAX_ROWS && <div className="px-3 py-1 text-right"><Button variant="ghost" size="sm" onClick={loadMore} data-testid={`${kind}-more`}>Load more</Button></div>}
    </div>
  );
}

const companyCell = (r: OnboardingQueueRow) => (
  <span className="flex items-center gap-2"><Avatar name={companyText(r)} /><span className="truncate font-medium text-dash-fg" title={companyText(r)}>{companyText(r)}</span></span>
);
const actionsCell = (r: OnboardingQueueRow) => (
  <span className="flex items-center gap-3 whitespace-nowrap">
    <Link href={`/postings/${r.postingId}`} className="text-dash-fg hover:underline" data-testid={`view-${r.postingId}`}>View</Link>
    {r.url && <a href={r.url} target="_blank" rel="noreferrer noopener" aria-label={`Open the original posting #${r.postingId}`} className="text-dash-muted hover:text-dash-fg"><ExternalLink aria-hidden="true" className="h-3.5 w-3.5" /></a>}
  </span>
);

export function OnboardingConsole() {
  const [q, setQ] = useState<{ execution: QueueOpts; discovery: QueueOpts; heavy: QueueOpts; retry: QueueOpts; catalog: LaneCatalogQuery }>({
    execution: {}, discovery: {}, heavy: {}, retry: {}, catalog: { sort: "lane", dir: "asc" },
  });
  return <ScreenSnapshotProvider screen="onboarding" params={q} everyMs={2_000}><ConsoleBody q={q} setQ={setQ} /></ScreenSnapshotProvider>;
}

type ConsoleQuery = { execution: QueueOpts; discovery: QueueOpts; heavy: QueueOpts; retry: QueueOpts; catalog: LaneCatalogQuery };
const CLASS_LABEL = { execution: "Execution", discovery: "Discovery", heavy: "Heavy Discovery", retry: "Delayed Retry" } as const;
const CLASS_ICON = { execution: Settings, discovery: Search, heavy: Database, retry: Share2 } as const;
function ConsoleBody({ q, setQ }: { q: ConsoleQuery; setQ: (v: ConsoleQuery) => void }) {
  const { view, error } = useScreenSnapshot<OnboardingView>();
  const pageOf = (kind: QueueKind): ObservabilityResult<OnboardingQueuePage> | null => (view ? { state: "ok", data: view[kind] } : error ? { state: "error", reason: error } : null);
  const workers = view?.workers ?? null;
  const n = (v: number | undefined) => v === undefined ? "—" : v;

  return (
    <div data-testid="onboarding-console" className="space-y-3 p-4 md:p-6">
      <PageHeader data-testid="console-hero" title="Onboarding Console" subtitle="Extract. Understand. Route. At scale." actions={<><ScreenFreshness /><ScreenSettings title="Onboarding settings" hash="onboarding_worker_limits"><WorkerLimits /><RetrievalRetryCard /></ScreenSettings></>} />

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4" data-testid="kpi-strip">
        {(["execution", "discovery", "heavy", "retry"] as QueueKind[]).map((kind) => {
          const page = view?.[kind]; const cap = workers?.classes[kind]; const Icon = CLASS_ICON[kind];
          const diag = view?.diagnostics?.[kind];
          const waits = diag?.nonRunnable;
          const waitSummary = page && page.runnable === 0 && page.total > 0 && waits ? [
            waits.providerRateLimit ? `${waits.providerRateLimit} provider rate limit` : null,
            waits.timed ? `${waits.timed} timed wait` : null,
            waits.inFlight ? `${waits.inFlight} in flight` : null,
            waits.blocked ? `${waits.blocked} blocked` : null,
            waits.other ? `${waits.other} not eligible` : null,
          ].filter(Boolean).join(" · ") : null;
          const reason = diag?.reason === "waiting_next_pass" ? "waiting next pass" : diag?.reason === "supervisor_not_running" ? "supervisor stopped" : diag?.reason === "module_stopped" ? "module stopped" : waitSummary;
          return <Kpi key={kind} testid={`kpi-${kind}`} icon={Icon} label={CLASS_LABEL[kind]}
            queue={page ? page.total : "—"} runnable={page ? page.runnable : "—"}
            workers={cap ? `${cap.active + cap.dispatching}/${cap.max}` : "—"} sub={reason} />;
        })}
      </div>

      <p className="px-1 text-xs text-dash-muted" data-testid="worker-cue">Each class has its own maximum concurrency; current active/max remains in the KPIs. Short jobs can complete between 2-second snapshots, so per-worker history lives in <Link href="/observability/onboarding" className="text-dash-fg underline" data-testid="worker-observability-link">Onboarding Observability</Link> instead of rendering permanently empty slot rows here.</p>

      <div className="grid gap-3 xl:grid-cols-2" data-testid="queue-grid-top">
        <QueueRow kind="execution" page={pageOf("execution")} opts={q.execution} setOpts={(o) => setQ({ ...q, execution: o })} />
        <QueueRow kind="retry" page={pageOf("retry")} opts={q.retry} setOpts={(o) => setQ({ ...q, retry: o })} />
      </div>
      <div className="grid gap-3 xl:grid-cols-2" data-testid="queue-grid-bottom">
        <QueueRow kind="discovery" page={pageOf("discovery")} opts={q.discovery} setOpts={(o) => setQ({ ...q, discovery: o })} />
        <QueueRow kind="heavy" page={pageOf("heavy")} opts={q.heavy} setOpts={(o) => setQ({ ...q, heavy: o })} />
      </div>

      <LaneCatalog query={q.catalog} setQuery={(catalog) => setQ({ ...q, catalog })} />
    </div>
  );
}

function QueueRow({ kind, page, opts, setOpts }: { kind: QueueKind; page: ObservabilityResult<OnboardingQueuePage> | null; opts: QueueOpts; setOpts: (o: QueueOpts) => void }) {
  const Icon = CLASS_ICON[kind];
  const title = `${CLASS_LABEL[kind]} Queue`;
  const subtitle = kind === "execution" ? "First-attempt postings with a known strategy, in canonical FIFO order"
    : kind === "discovery" ? "Lanes that still need a healthy strategy or recovery"
    : kind === "heavy" ? "Postings escalated to expensive browser-heavy strategy discovery"
    : "Due retry work; future next-at postings remain waiting without occupying a worker";
  const empty = kind === "execution" ? "No posting waits for execution." : kind === "discovery" ? "No posting is waiting for a strategy." : kind === "heavy" ? "No posting waits for Heavy Discovery." : "No retry is due now.";
  const data = page?.state === "ok" ? page.data : null;
  return (
    <div data-testid={`${kind}-row`}>
      <Section className="h-full" id={`${kind}-queue`} icon={Icon} title={title} subtitle={subtitle} count={data ? `${data.total} postings` : undefined}>
        <QueueList kind={kind} page={page} opts={opts} setOpts={setOpts} empty={empty}
          cols={kind === "discovery"
            ? [{ key: "company", label: "Company", cls: "w-36" }, { key: "role", label: "Role" }, { key: "lane", label: "Lane / Family", cls: "w-40" }, { key: "reason", label: "Reason", cls: "w-36" }, { key: "age", label: "Age", cls: "w-12" }, { key: "status", label: "Status", cls: "w-44" }]
            : kind === "heavy"
              ? [{ key: "company", label: "Company", cls: "w-32" }, { key: "role", label: "Role" }, { key: "stage", label: "Stage", cls: "w-32" }, { key: "lane", label: "Lane / Family", cls: "w-36" }, { key: "age", label: "Age", cls: "w-12" }, { key: "status", label: "Status", cls: "w-44" }]
              : [{ key: "company", label: "Company", cls: "w-32" }, { key: "role", label: "Role" }, { key: "strategy", label: "Strategy", cls: "w-32" }, { key: "lane", label: "Lane / Family", cls: "w-36" }, { key: "age", label: "Age", cls: "w-12" }, { key: "status", label: "Status", cls: "w-44" }]}
          render={(r) => kind === "discovery"
            ? [companyCell(r), <span key="r">{r.role}</span>, laneText(r), <span key="rs" title={r.reason ?? ""}>{r.reason ?? "—"}</span>, ageText(r.ageSeconds), statusCell(r)]
            : kind === "heavy"
              ? [companyCell(r), <span key="r">{r.role}</span>, <span key="st">{r.stageLabel}</span>, laneText(r), ageText(r.ageSeconds), statusCell(r)]
              : [companyCell(r), <span key="r">{r.role}</span>, r.strategy ? <Badge key="st">{r.strategy.label}</Badge> : "—", laneText(r), ageText(r.ageSeconds), statusCell(r)]} />
      </Section>
    </div>
  );
}
