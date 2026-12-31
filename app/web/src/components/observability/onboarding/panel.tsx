import { cn } from "@/lib/cn";
import "./onboarding.css";
import { Card, StatusPill, type Status } from "@/components/scope-ui";
import { describeMetric, type MetricValue } from "@/lib/onboarding-observability";

export function Panel({ title, status, statusLabel, testId, className = "", children }: { title: string; status?: Status; statusLabel?: string; testId?: string; className?: string; children: React.ReactNode }) {
  return (
    <Card as="section" className={cn("p-4", className)} data-testid={testId} aria-label={title}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-landing">{title}</h2>
        {status && <StatusPill status={status} label={statusLabel ?? status} />}
      </div>
      <div className="mt-3">{children}</div>
    </Card>
  );
}

/** One KPI tile: a canonical API value with its unit, or the API's own unavailable reason. Null is never shown as zero. */
export function KpiCard({ name, label, m }: { name: string; label: string; m: MetricValue | undefined }) {
  const v = describeMetric(m);
  return (
    <Card className="p-3" data-testid={`onb-metric-${name}`} data-kind={v.kind}>
      <p className="onb-label">{label}</p>
      {v.kind === "unavailable" ? (
        <p className="mt-1 text-sm text-faint">Unavailable <span className="text-xs">({v.reason})</span></p>
      ) : (
        <p className="mt-1 text-xl font-semibold tabular-nums text-landing">
          {v.text} <span className="text-xs font-normal text-muted">{v.unit}</span>
          {v.kind === "observed_zero" && <span className="ml-1.5 text-xs font-normal text-muted">observed zero</span>}
          {v.fraction && <span className="ml-1.5 text-xs font-normal text-muted">({v.fraction})</span>}
        </p>
      )}
    </Card>
  );
}

/** A storyboard region the canonical read models do not support: stated as not measured, never filled with a guess. */
export function NotMeasured({ title, items, testId }: { title: string; items: readonly string[]; testId: string }) {
  return (
    <Card as="section" className="p-4" data-testid={testId} aria-label={title}>
      <h2 className="text-sm font-semibold text-landing">{title}</h2>
      <p className="mt-1 text-xs text-muted">Not measured: the historical read model does not record these, so nothing is shown instead of an estimate.</p>
      <ul className="mt-2 grid gap-1 text-xs text-faint sm:grid-cols-2">
        {items.map((i) => <li key={i} data-kind="not_measured"><span className="text-muted">N/A</span> · {i}</li>)}
      </ul>
    </Card>
  );
}
