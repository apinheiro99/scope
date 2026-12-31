"use client";

// Shared chrome of the Onboarding surfaces (Task #787): the neon card, the canonical status pills and the section frame, extracted
// from console.tsx so the Lane Strategy Catalog reuses them instead of redrawing. Presentation only.
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "@/components/scope-ui";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { cn } from "@/lib/cn";

/** Backend status vocabulary -> pill text and tone (presentation only). */
export const PILL: Record<string, { label: string; tone: BadgeTone }> = {
  classifying: { label: "Classifying", tone: "info" },
  queued: { label: "Queued", tone: "info" },
  ready: { label: "Ready", tone: "good" },
  known: { label: "Known", tone: "good" },
  cooling_down: { label: "Cooling Down", tone: "warn" },
  waiting: { label: "Waiting", tone: "warn" },
  recovering: { label: "Recovering", tone: "accent" },
  unresolved: { label: "Unresolved", tone: "bad" },
  blocked: { label: "Blocked", tone: "bad" },
  running: { label: "Running", tone: "good" },
  active: { label: "Active", tone: "good" },
  discovery: { label: "Discovery", tone: "info" },
  revalidating: { label: "Revalidating", tone: "accent" },
  throttled: { label: "Throttled", tone: "warn" },
  works: { label: "Works", tone: "good" },
  learning: { label: "Learning", tone: "info" },
  not_readable: { label: "Not readable", tone: "bad" },
  ok: { label: "OK", tone: "good" },
  idle: { label: "Idle", tone: "muted" },
};
export function Pill({ status }: { status: string }) {
  const p = PILL[status] ?? { label: status, tone: "muted" as const };
  return <Badge tone={p.tone} data-testid={`pill-${status}`}>{p.label}</Badge>;
}

export function Section({ id, icon: Icon, title, subtitle, count, right, children, className = "" }: { id: string; icon: LucideIcon; title: string; subtitle: string; count?: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card as="section" variant="framed" id={id} aria-labelledby={`${id}-title`} className={cn("p-0", className)} data-testid={id}>
      <header className="flex items-start gap-3 px-4 pt-3">
        <Icon aria-hidden="true" className="mt-0.5 h-6 w-6 shrink-0 text-dash-primary" strokeWidth={1.6} />
        <div className="min-w-0 flex-1">
          <h2 id={`${id}-title`} className="text-base font-semibold text-dash-fg">{title}</h2>
          <p className="text-xs text-dash-muted">{subtitle}</p>
        </div>
        {count && <Badge data-testid={`${id}-count`}>{count}</Badge>}
        {right}
      </header>
      {children}
    </Card>
  );
}

/** Local explanation for a term: keyboard-focusable, definition in the native tooltip and in the accessible name. */
export function Tip({ text, children }: { text: string; children: ReactNode }) {
  return <span tabIndex={0} title={text} aria-label={`${typeof children === "string" ? children : ""}: ${text}`} className="cursor-help underline decoration-dotted underline-offset-2">{children}</span>;
}
