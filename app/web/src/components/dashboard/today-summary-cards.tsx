"use client";

import { MetricCard, type MetricTone } from "@/components/scope-ui";

export type TodaySummary = {
  awaitingDecision: number;
  followUpsDue: number;
  freshMatches: number | null; // null = no reliable source found (never 0-as-guess)
  appliedPipeline: number;
};

export function TodaySummaryCards({ summary }: { summary: TodaySummary }) {
  // Zero is always neutral (white) — never a "random green"/colored zero.
  // Only "Awaiting decision" escalates to crimson: it's the one number that
  // represents real, unresolved pressure. The others use the muted
  // copper/green accents for their own non-zero state instead of red.
  return (
    <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <MetricCard
        title="Awaiting decision"
        value={summary.awaitingDecision}
        subtext="Ready for review"
        ctaLabel="Review in Today"
        href="/today"
        tone={summary.awaitingDecision > 0 ? "crimson" : "neutral"}
      />
      <MetricCard
        title="Follow-ups due"
        value={summary.followUpsDue}
        subtext="Need action"
        ctaLabel="View follow-ups"
        href="/pipeline/followups"
        tone={summary.followUpsDue > 0 ? "attention" : "neutral"}
      />
      <MetricCard
        title="Fresh matches"
        value={summary.freshMatches === null ? "Unknown" : summary.freshMatches}
        subtext="Discovered recently"
        ctaLabel="Review in Today"
        href="/today"
        tone="neutral"
      />
      <MetricCard
        title="Active pipeline"
        value={summary.appliedPipeline}
        subtext="Applied, in process, or interviewing"
        ctaLabel="Open Pipeline"
        href="/pipeline?tab=ALL"
        tone={summary.appliedPipeline > 0 ? "ok" : "neutral"}
      />
    </section>
  );
}
