"use client";

// Pipeline components - the operational view of the eight canonical components
// (Taiga Story #198 / Epic #186), backed by GET /pipeline/components. Workers
// are switched on and off in Observability, not here. The scheduler heartbeat is Infrastructure, listed apart from the pipeline.
import type { ObservabilityResult, PipelineComponentsData, PipelineComponentView } from "@/lib/observability";
import { Card, StatusBadge } from "@/components/scope-ui";
import { humanizeTimestamp } from "@/lib/format-time";
import { Button } from "@/components/ui/button";
import { showToast } from "@/lib/toast";

type Fix = NonNullable<PipelineComponentView["fix"]>;
const FIX_PATH: Record<Fix["id"], string> = { "disable-dead-sources": "/api/sources/disable-dead" };

async function runFix(fix: Fix, done: () => void) {
  const res = await fetch(FIX_PATH[fix.id], { method: "POST" }).catch(() => null);
  if (!res?.ok) return showToast("Could not apply the fix", "error");
  showToast("Fixed");
  done();
}

const KIND_LABEL: Record<PipelineComponentView["kind"], string> = { job: "Scheduled job", stage: "Runs inside a collector run", store: "Store" };

function Metric({ label, value }: { label: string; value: number | string | null }) {
  const shown = value === null ? "—" : typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? humanizeTimestamp(value) : String(value);
  return (
    <div className="flex justify-between gap-3 text-xs">
      <dt className="text-dash-muted">{label}</dt>
      <dd className="font-medium text-dash-fg" data-metric={label}>{shown}</dd>
    </div>
  );
}

function ComponentCard({ c, index, onFixed }: { c: PipelineComponentView; index: number; onFixed: () => void }) {
  return (
    <Card as="li" id={c.id} data-testid={`pipeline-component-${c.id}`} data-status={c.status} className="p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-wide text-dash-muted">{index + 1} · {KIND_LABEL[c.kind]}</p>
          <h3 className="text-sm font-semibold text-dash-fg">{c.name}</h3>
        </div>
        <StatusBadge status={c.status} size="sm" />
      </div>
      <p className="mt-2 text-xs text-dash-fg" data-testid="component-reason">{c.reason}</p>
      <dl className="mt-3 space-y-1">
        {c.metrics.map((m) => <Metric key={m.key} label={m.label} value={m.value} />)}
        <Metric label="Last activity" value={c.lastActivityAt} />
      </dl>
      {c.problems.length > 0 && (
        <ul className="mt-3 list-disc space-y-1 pl-4 text-xs text-dash-fg" data-testid="component-problems">
          {c.problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      {c.fix && (
        <Button variant="soft" size="sm" className="mt-3" onClick={() => void runFix(c.fix!, onFixed)}>{c.fix.label}</Button>
      )}
    </Card>
  );
}

/** Renders the pipeline components of the Health snapshot; the backend already aligned each job's status with its scheduler pill. */
export function PipelineComponentsCard({ result, onFixed }: { result: ObservabilityResult<PipelineComponentsData> | null; onFixed: () => void }) {
  return (
    <section id="pipeline-components" className="card-surface mt-6 rounded-[var(--radius-lg,1rem)] border" aria-labelledby="pipeline-components-title">
      <div className="border-b border-dash-border px-4 py-3">
        <h2 id="pipeline-components-title" className="text-sm font-semibold text-dash-fg">Pipeline components</h2>
        <p className="mt-0.5 text-xs text-dash-muted">The eight stages, in pipeline order.</p>
      </div>
      {result === null && <p className="p-4 text-xs text-dash-muted">Loading…</p>}
      {result && result.state !== "ok" && <p role="alert" className="p-4 text-xs text-dash-error">Could not load the pipeline components ({result.reason}).</p>}
      {result?.state === "ok" && (
        <div className="p-3">
          <ol className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {result.data.components.map((c, i) => (
              <ComponentCard key={c.id} c={c} index={i} onFixed={onFixed} />
            ))}
          </ol>
          <h3 className="mb-2 mt-5 text-[11px] font-semibold uppercase tracking-wide text-dash-muted">Infrastructure (not a pipeline stage)</h3>
          <ul className="grid gap-3 md:grid-cols-2">
            {result.data.infrastructure.map((i) => (
              <Card as="li" key={i.id} data-testid={`pipeline-infrastructure-${i.id}`} data-status={i.status} className="p-4">
                <div className="flex items-start justify-between gap-2">
                  <h4 className="text-sm font-semibold text-dash-fg">{i.name}</h4>
                  <StatusBadge status={i.status} size="sm" />
                </div>
                <p className="mt-2 text-xs text-dash-fg">{i.reason}</p>
                <dl className="mt-3 space-y-1"><Metric label="Last activity" value={i.lastActivityAt} /></dl>
              </Card>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
