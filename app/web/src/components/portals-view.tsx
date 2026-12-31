"use client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import { useMemo, useState } from "react";
import Link from "next/link";
import { Loader2, Radar, Wrench } from "lucide-react";
import { CompanyLogo } from "@/components/company-logo";
import { useJobs, type Job } from "@/components/jobs/job-store";
import { cn } from "@/lib/cn";

type Company = { name: string; status: string; detail: string };
type Result = { available: boolean; configured: boolean; companies: Company[] };

const TONE: Record<string, { dot: string; label: string; chip: string }> = {
  live: { dot: "bg-dash-ok", label: "live", chip: "bg-dash-ok-bg text-dash-ok" },
  empty: { dot: "bg-action-primary", label: "live · empty", chip: "bg-dash-warn-bg text-dash-warn" },
  broken: { dot: "bg-action-danger", label: "broken", chip: "bg-dash-error-bg text-dash-error" },
  skipped: { dot: "bg-dash-neutral", label: "no ATS", chip: "bg-surface-hover text-muted" },
};
const ORDER: Record<string, number> = { broken: 0, empty: 1, live: 2, skipped: 3 };

export function PortalsView() {
  const [res, setRes] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState(false);
  const { jobs, startJob } = useJobs();

  // map the agentic "fix-portal" workers to the company they're repairing
  const fixByCompany = useMemo(() => {
    const m = new Map<string, (typeof jobs)[number]>();
    for (const j of jobs) {
      if (j.kind !== "fix-portal" || !j.input) continue;
      const ex = m.get(j.input);
      if (!ex || j.startedAt > ex.startedAt) m.set(j.input, j);
    }
    return m;
  }, [jobs]);

  function check() {
    setLoading(true);
    setFetchError(false);
    fetch("/api/portals/verify")
      .then((r) => {
        if (!r.ok) throw new Error(`portals verify failed: ${r.status}`);
        return r.json();
      })
      .then(setRes)
      .catch(() => setFetchError(true))
      .finally(() => setLoading(false));
  }

  const companies = res?.companies ?? [];
  const broken = companies.filter((c) => c.status === "broken");
  const liveN = companies.filter((c) => c.status === "live" || c.status === "empty").length;
  const skippedN = companies.length - liveN - broken.length;
  const sorted = [...companies].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9));

  return (
    <div>
      <div className="flex items-center gap-3">
        <Button
          onClick={check}
          disabled={loading}
          variant="primary"
        >
          {loading ? <Loader2 className="size-4 animate-spin" /> : <Radar className="size-4" />}
          Check portal health
        </Button>
        {loading && <span className="text-xs text-faint">Probing each company&apos;s ATS… (~30–60s)</span>}
      </div>

      {fetchError && (
        <Card as="p" variant="dashed" className="mt-4 p-4 text-sm text-muted">
          Couldn&apos;t reach the server to check portals — the request failed. Try again in a moment;
          if it keeps failing, check that the web app&apos;s API is running.
        </Card>
      )}
      {res && !fetchError && !res.available && (
        <Card as="p" variant="dashed" className="mt-4 p-4 text-sm text-muted">
          <code className="text-foreground">verify-portals.mjs</code> not found — this needs a complete SCOPE
          checkout (the web orchestrates the core&apos;s validator).
        </Card>
      )}
      {res && res.available && !res.configured && (
        <Card as="p" variant="dashed" className="mt-4 p-4 text-sm text-muted">
          No <code className="text-foreground">portals.yml</code> yet — ask the assistant to set up the companies to scan.
        </Card>
      )}

      {res && res.configured && (
        <div className="mt-5">
          <p className="text-sm text-muted">
            <span className="tabular-nums text-dash-ok">{liveN}</span> live ·{" "}
            <span className="tabular-nums text-dash-error">{broken.length}</span> broken ·{" "}
            <span className="tabular-nums">{skippedN}</span> not checked ·{" "}
            <span className="tabular-nums">{companies.length}</span> companies in portals.yml
          </p>
          <p className="mt-1 text-xs text-faint">
            This is your hand-picked list. The enabled ATS sources on <Link href="/observability/health" className="underline">Health</Link> are
            a separate, larger list that the scheduled scan reads.
          </p>
          {broken.length > 0 && (
            <Card variant="bad" className="mt-3 px-4 py-3 text-sm">
              <span className="font-medium text-dash-error">
                {broken.length} {broken.length === 1 ? "company silently drops" : "companies silently drop"} from every
                scan
              </span>{" "}
              <span className="text-muted">
                — their careers link is broken. Fix the <code>careers_url</code> in <code>portals.yml</code> (or ask the
                assistant to repair them).
              </span>
            </Card>
          )}
          <Card as="ul" className="p-0 mt-4 divide-y divide-border overflow-hidden">
            {sorted.map((c) => {
              const t = TONE[c.status] ?? TONE.skipped;
              return (
                <li key={c.name} className="flex items-center gap-3 px-4 py-2.5">
                  <CompanyLogo name={c.name} size={20} />
                  <span className={cn("size-1.5 shrink-0 rounded-full", t.dot)} />
                  <span className="shrink-0 text-sm font-medium">{c.name}</span>
                  <span className="truncate font-mono text-xs text-faint">{c.detail}</span>
                  <div className="ml-auto flex shrink-0 items-center gap-2">
                    {c.status === "broken" && <FixAffordance company={c.name} job={fixByCompany.get(c.name)} onFix={() => startJob({ title: `Fix · ${c.name}`, subtitle: "repair portal slug", kind: "fix-portal", input: c.name, page: "/explore/portals" })} />}
                    <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-semibold", t.chip)}>{t.label}</span>
                  </div>
                </li>
              );
            })}
          </Card>
        </div>
      )}
    </div>
  );
}

function FixAffordance({ company, job, onFix }: { company: string; job?: Job; onFix: () => void }) {
  if (job?.status === "running")
    return (
      <Link href={`/jobs/${job.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-brand-text">
        <Loader2 className="size-3 animate-spin" /> Fixing…
      </Link>
    );
  if (job?.status === "done")
    return (
      <Link href={`/jobs/${job.id}`} className="text-xs font-medium text-dash-ok">
        repaired · re-check
      </Link>
    );
  return (
    <Button
      onClick={onFix}
      title={`Have the agent repair ${company}'s portal slug`}
      variant="outline" size="sm"
    >
      <Wrench className="size-3" /> Fix
    </Button>
  );
}
