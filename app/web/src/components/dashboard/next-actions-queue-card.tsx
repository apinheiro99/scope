"use client";

import { buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import Link from "next/link";
import type { NextAction } from "@/lib/dashboard-status";

const INDICATOR_TONE: Record<NextAction["tone"], string> = {
  ok: "bg-dash-neutral",
  attention: "bg-dash-warn",
  error: "bg-dash-error",
};

type FlowStep = {
  label: string;
  detail: string;
};

// Workflow-preview layout: item 1 stays the real, highlighted primary CTA
// (sourced from real counts, same as before). Steps 2-5 are flow guidance
// only — not automated state, no counters, no Done/Blocked/Ready badges yet.
// Real cyclic tracking (Ready/Done/Blocked/Empty/Unknown per item) is future
// work — see Taiga #340.
const FLOW_STEPS: FlowStep[] = [
  { label: "Decide reviewed roles", detail: "Apply, skip, or hold for later." },
  { label: "Prepare application", detail: "Tailor CV or notes when needed." },
  { label: "Mark applied", detail: "After applying externally." },
  { label: "Track follow-up", detail: "Monitor replies, follow-ups, and interviews." },
];

export function NextActionsQueueCard({
  action,
}: {
  action: NextAction;
  followUpsDue: number;
  freshMatches: number | null;
  appliedPipeline: number;
  hasAttention?: boolean;
  hasUnknown?: boolean;
}) {
  return (
    <Card as="section" className="p-4">
      <h2 className="text-sm font-semibold text-dash-fg">Next actions</h2>

      <Card variant={action.tone === "error" ? "bad" : action.tone === "attention" ? "warn" : "default"} className="relative mt-3 overflow-hidden p-3.5">
        <span className={`absolute inset-y-0 left-0 w-1 ${INDICATOR_TONE[action.tone]}`} aria-hidden />
        <h3 className="text-base font-semibold text-dash-fg">{action.title}</h3>
        <p className="mt-1 text-xs text-dash-muted">{action.detail}</p>
        <Link
          href={action.ctaHref}
          className={buttonVariants({ variant: "primary", className: "mt-3" })}
        >
          {action.ctaLabel}
        </Link>
      </Card>

      <ol className="mt-2 flex flex-col">
        {FLOW_STEPS.map((step, i) => (
          <li
            key={step.label}
            className="flex items-baseline gap-2 border-b border-dash-border py-1.5 text-sm last:border-b-0"
            title={`${step.label} — ${step.detail}`}
          >
            <span className="text-xs text-dash-muted">{i + 2}.</span>
            <span className="font-medium text-dash-fg">{step.label}</span>
            <span className="text-dash-muted">— {step.detail}</span>
          </li>
        ))}
      </ol>

      <p className="mt-2 text-[11px] italic text-dash-muted">Workflow preview — live reordering will be wired later.</p>
    </Card>
  );
}
