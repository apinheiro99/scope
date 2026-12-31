import Link from "next/link";
import { cn } from "@/lib/cn";

export type MetricTone = "crimson" | "ok" | "attention" | "neutral";

const VALUE_TONE: Record<MetricTone, string> = {
  crimson: "text-[var(--crimson-bright,var(--brand-text))]",
  ok: "text-[var(--ok,#86efac)]",
  attention: "text-[var(--attention,#ff9a1f)]",
  neutral: "text-[var(--fg,var(--dash-fg))]",
};

/**
 * Generic KPI tile — a link-wrapped stat with title/value/subtext and an
 * optional CTA. Backs Dashboard's summary strip; any future page renders the
 * same tile by passing its own numbers instead of re-implementing the card.
 */
export function MetricCard({
  title,
  value,
  subtext,
  ctaLabel,
  href,
  tone = "neutral",
  className,
}: {
  title: string;
  value: React.ReactNode;
  subtext?: string;
  ctaLabel?: string;
  href?: string;
  tone?: MetricTone;
  className?: string;
}) {
  const body = (
    <>
      <div>
        <p className="text-xs font-medium uppercase tracking-[0.1em] text-dash-muted">{title}</p>
        <p className={cn("mt-1.5 text-2xl font-semibold tabular-nums", VALUE_TONE[tone])}>{value}</p>
        {subtext && <p className="mt-0.5 text-xs text-dash-muted">{subtext}</p>}
      </div>
      {ctaLabel && (
        <span className="inline-flex w-fit items-center gap-0.5 text-[11px] font-medium text-dash-muted/80 transition group-hover:text-[var(--crimson-bright,var(--dash-primary))]">
          {ctaLabel}
          <span aria-hidden className="transition group-hover:translate-x-0.5">→</span>
        </span>
      )}
    </>
  );
  const cls = cn(
    "card-surface group flex flex-col gap-2 rounded-[var(--radius-lg,1rem)] border p-4 transition-colors",
    href && "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--crimson,var(--dash-primary))]",
    className,
  );
  if (href) {
    return (
      <Link href={href} aria-label={`${title}: ${typeof value === "string" || typeof value === "number" ? value : "value"}. ${subtext ?? ""} ${ctaLabel ?? ""}`} className={cls}>
        {body}
      </Link>
    );
  }
  return <div className={cls}>{body}</div>;
}
