"use client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import { useEffect, useMemo, useState } from "react";
import { Undo2 } from "lucide-react";
import { useJobs } from "@/components/jobs/job-store";
import type { InboxJob } from "@/lib/scope";
import type { AtsSource } from "@/lib/explore";
import { ATS_SOURCES } from "@/lib/explore";
import { daysSince, type Seniority } from "@/lib/inbox";
import type { InboxQuery, InboxView } from "@/lib/inbox-view";
import { FacetChips } from "./facet-chips";
import { ActiveResumeNote } from "@/components/resumes/active-resume-note";
import { activeResume, type ResumesView } from "@/lib/resumes";
import { InboxTable, type RowScore } from "./inbox-table";
import { ShortlistTray, type ShortItem } from "./shortlist-tray";
import { DEFAULT_INBOX_SORT, isDefaultInboxSort, type InboxSort } from "@/lib/inbox-table";
import { cn } from "@/lib/cn";

const SHORTLIST_KEY = "scope:shortlist";
const HIDDEN_KEY = "scope:hidden";
const CONFIG_KEY = "scope:config";
const PAGE_SIZE = 100;

// The inbox as a TRIAGE surface: Abundance → Triage → Shortlist → Opt-in Score.
// Default is a small fresh batch (never the full wall); free facets + Save/Skip narrow
// it; only "Score shortlist" spends tokens. 🔴 The shell is agnostic to what makes a
// role relevant — order is freshness with a single documented plug point.
export function InboxTriage({ pending, resumes }: { pending: number; resumes: ResumesView }) {
  const { jobs, startJob } = useJobs();

  // facets
  const [within, setWithin] = useState<number | null>(null);
  const [sources, setSources] = useState<Set<AtsSource>>(() => new Set());
  const [seniorities, setSeniorities] = useState<Set<Seniority>>(() => new Set());
  const [locQ, setLocQ] = useState("");
  const [kw, setKw] = useState("");
  const [minMatch, setMinMatch] = useState<number | null>(null);
  const [sort, setSort] = useState<InboxSort>(DEFAULT_INBOX_SORT);
  const [shown, setShown] = useState(PAGE_SIZE);

  // persisted triage state + ephemeral selection/undo
  const [shortlist, setShortlist] = useState<ShortItem[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [undo, setUndo] = useState<{ label: string; fn: () => void } | null>(null);
  const [hasCli, setHasCli] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    try {
      const s = localStorage.getItem(SHORTLIST_KEY);
      if (s) setShortlist(JSON.parse(s));
      const h = localStorage.getItem(HIDDEN_KEY);
      if (h) setHidden(JSON.parse(h));
      const c = localStorage.getItem(CONFIG_KEY);
      setHasCli(!!(c && JSON.parse(c).cliId));
    } catch {
      /* ignore */
    }
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (loaded) try { localStorage.setItem(SHORTLIST_KEY, JSON.stringify(shortlist)); } catch { /* quota */ }
  }, [shortlist, loaded]);
  useEffect(() => {
    if (loaded) try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden)); } catch { /* quota */ }
  }, [hidden, loaded]);
  // auto-dismiss the undo toast
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 5000);
    return () => clearTimeout(t);
  }, [undo]);

  // stable "now" for freshness (per mount)
  const now = useMemo(() => Date.now(), []);

  // EVALUADA lookup: the latest evaluate worker per posting URL (running → badge).
  const scoreByUrl = useMemo(() => {
    const best = new Map<string, (typeof jobs)[number]>();
    for (const j of jobs) {
      if (!j.input || j.kind !== "evaluate") continue;
      const ex = best.get(j.input);
      if (!ex || j.startedAt > ex.startedAt) best.set(j.input, j);
    }
    const m = new Map<string, RowScore>();
    for (const [url, j] of best) {
      m.set(url, { score: j.result?.score ?? null, tone: j.result?.tone ?? "muted", jobId: j.id, running: j.status === "running" });
    }
    return m;
  }, [jobs]);

  // The page is read again when another resume becomes active and while its postings are being matched.
  const active = activeResume(resumes);
  const matchState = `${active?.id}:${active?.version}:${resumes.progress?.done}`;

  // Filtering, order and counts run on the server over ALL postings; the browser holds one page.
  const [view, setView] = useState<InboxView | null>(null);
  const query = JSON.stringify({ within, sources: [...sources], seniorities: [...seniorities], location: locQ, keyword: kw, minMatch, sort, hidden, limit: shown } satisfies InboxQuery);
  useEffect(() => {
    if (!loaded) return;
    const abort = new AbortController();
    const t = setTimeout(() => {
      fetch("/api/inbox", { method: "POST", body: query, signal: abort.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setView(d))
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(t);
      abort.abort();
    };
  }, [query, loaded, pending, matchState]);

  const anyFacet = within != null || sources.size > 0 || seniorities.size > 0 || locQ.trim() !== "" || kw.trim() !== "" || minMatch != null;
  const visible = (view?.rows ?? []).map((job) => ({ job, age: daysSince(job.postedAt, now) }));
  const matches = view?.matches ?? 0;
  const availSources = ATS_SOURCES.filter((s) => view?.availSources.includes(s));
  const availSeniorities = view?.availSeniorities ?? [];
  const hiddenCount = hidden.length;

  const clearAll = () => {
    setWithin(null);
    setSources(new Set());
    setSeniorities(new Set());
    setLocQ("");
    setKw("");
    setMinMatch(null);
    setSort(DEFAULT_INBOX_SORT);
    setShown(PAGE_SIZE);
  };

  const isShortlisted = (url: string) => shortlist.some((s) => s.url === url);

  const save = (job: InboxJob) => {
    if (isShortlisted(job.url)) return;
    setShortlist((s) => [...s, { url: job.url, company: job.company, role: job.role }]);
  };
  const skip = (job: InboxJob) => {
    setHidden((h) => (h.includes(job.url) ? h : [...h, job.url]));
    setUndo({ label: `Skipped ${job.company}`, fn: () => setHidden((h) => h.filter((u) => u !== job.url)) });
  };
  const toggleSelect = (url: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(url)) n.delete(url);
      else n.add(url);
      return n;
    });
  const saveSelected = () => {
    const add = visible
      .filter((e) => selected.has(e.job.url) && !isShortlisted(e.job.url))
      .map((e) => ({ url: e.job.url, company: e.job.company, role: e.job.role }));
    if (add.length) setShortlist((s) => [...s, ...add]);
    setSelected(new Set());
  };

  const estimate = useMemo(() => {
    const samples = jobs.filter((j) => j.kind === "evaluate" && j.status === "done" && j.cost?.tokens).map((j) => j.cost!);
    if (!samples.length || shortlist.length === 0) return {};
    const avgT = samples.reduce((a, c) => a + c.tokens, 0) / samples.length;
    const usds = samples.filter((s) => s.usd != null).map((s) => s.usd!);
    const avgUsd = usds.length ? usds.reduce((a, c) => a + c, 0) / usds.length : undefined;
    return { tokens: Math.round(avgT * shortlist.length), usd: avgUsd != null ? +(avgUsd * shortlist.length).toFixed(2) : undefined };
  }, [jobs, shortlist.length]);

  const scoreShortlist = () => {
    const batchId = `shortlist-${Date.now()}`;
    for (const it of shortlist) {
      startJob({ title: `Score · ${it.company}`, subtitle: it.role, kind: "evaluate", input: it.url, page: "/pipeline", batchId });
    }
    setShortlist([]); // sent — the rows flip to Scoring… → badge via scoreByUrl
  };

  // The parent (PipelineView) renders the rich empty-inbox card; here we always
  // have ≥1 raw posting.
  if (!view) return <p className="mt-4 text-sm text-muted" data-testid="inbox-loading">Loading…</p>;

  return (
    <div className={cn("mt-4", shortlist.length > 0 && "pb-28 sm:pb-24")}>
      <div className="mb-3"><ActiveResumeNote view={resumes} /></div>
      <FacetChips
        within={within}
        setWithin={setWithin}
        sources={sources}
        toggleSource={(s) => setSources((set) => { const n = new Set(set); n.has(s) ? n.delete(s) : n.add(s); return n; })}
        seniorities={seniorities}
        toggleSeniority={(s) => setSeniorities((set) => { const n = new Set(set); n.has(s) ? n.delete(s) : n.add(s); return n; })}
        locQ={locQ}
        setLocQ={setLocQ}
        kw={kw}
        setKw={setKw}
        minMatch={minMatch}
        setMinMatch={setMinMatch}
        availSources={availSources}
        availSeniorities={availSeniorities}
        resultCount={matches}
        totalCount={view.total}
        anyActive={anyFacet || !isDefaultInboxSort(sort)}
        onClear={clearAll}
      />

      {/* batch header: fresh slice by default, or the full filtered set */}
      <div className="mt-4 flex items-baseline justify-between gap-3">
        <p className="text-sm font-medium text-foreground">
          {anyFacet ? `${matches} match${matches === 1 ? "" : "es"}` : "All roles"}
        </p>
        {hiddenCount > 0 && (
          <button type="button" onClick={() => setHidden([])} className="text-xs text-faint transition-colors hover:text-foreground">
            {hiddenCount} hidden · restore
          </button>
        )}
      </div>

      {/* multi-select action bar */}
      {selected.size > 0 && (
        <Card variant="accent" className="mt-2 flex items-center gap-3 px-3 py-2 text-sm">
          <span className="font-medium text-brand-text tabular-nums">{selected.size} selected</span>
          <Button onClick={saveSelected} variant="primary" size="sm">
            Save to shortlist
          </Button>
          <button type="button" onClick={() => setSelected(new Set())} className="text-xs text-muted hover:text-foreground max-sm:min-h-[44px]">
            Clear
          </button>
        </Card>
      )}

      {visible.length > 0 ? (
        <InboxTable
          rows={visible.map((e) => ({ job: e.job, age: e.age, scored: scoreByUrl.get(e.job.url) }))}
          sort={sort}
          onSort={(next) => { setSort(next); setShown(PAGE_SIZE); }}
          selected={selected}
          isShortlisted={isShortlisted}
          onToggleSelect={toggleSelect}
          onSave={save}
          onSkip={skip}
        />
      ) : (
        <Card variant="dashed" className="mt-3 px-6 py-10 text-center">
          <p className="font-display text-lg">No matches</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted">Loosen the filters to see more of your inbox.</p>
        </Card>
      )}

      {/* rows are shown in pages so a large inbox stays fast */}
      {matches > visible.length && (
        <button
          type="button"
          onClick={() => setShown((n) => n + PAGE_SIZE)}
          className="mt-3 inline-flex w-full items-center justify-center gap-1 rounded-xl border border-border bg-surface/40 py-2.5 text-sm font-medium text-muted transition-colors hover:border-brand/40 hover:text-brand-text max-sm:min-h-[44px]"
        >
          Show {Math.min(PAGE_SIZE, matches - visible.length)} more · {matches - visible.length} remaining
        </button>
      )}

      {/* empty-shortlist guidance (only once there's nothing saved) */}
      {shortlist.length === 0 && (
        <p className="mt-4 text-center text-xs text-faint">Save roles worth a look, then score them together — one token spend.</p>
      )}

      {/* undo toast (sits above the tray) */}
      {undo && (
        <div className={cn("fixed inset-x-0 z-40 flex justify-center px-4", shortlist.length > 0 ? "bottom-24 sm:bottom-24" : "bottom-6")}>
          <div className="inline-flex items-center gap-3 rounded-full border border-border bg-surface px-4 py-2 text-sm shadow-lg">
            <span className="text-muted">{undo.label}</span>
            <button type="button" onClick={() => { undo.fn(); setUndo(null); }} className="inline-flex items-center gap-1 font-medium text-brand-text max-sm:min-h-[44px]">
              <Undo2 className="size-3.5" /> Undo
            </button>
          </div>
        </div>
      )}

      <ShortlistTray
        items={shortlist}
        estimate={estimate}
        hasCli={hasCli}
        onRemove={(url) => setShortlist((s) => s.filter((x) => x.url !== url))}
        onClear={() => setShortlist([])}
        onScore={scoreShortlist}
      />
    </div>
  );
}
