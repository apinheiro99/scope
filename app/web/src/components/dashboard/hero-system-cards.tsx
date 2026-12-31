"use client";

import Link from "next/link";
import type { MonitoredSystem } from "@/lib/health-issues";
import { presentationFor } from "@/lib/status-canon";
import { RunningBadge } from "@/components/running-badge";

// Dashboard never invents its own system list or diagnosis text — this
// renders exactly the same monitored-system rows (composed once by the backend snapshot) Health's table
// renders, in the same order, so a row added/removed there is reflected
// here automatically. Clicking a card opens the same drawer Health opens
// for that row (via /health?issue=<anchor> deep link, health-page.tsx).
export function HeroSystemCards({ systems }: { systems: MonitoredSystem[] }) {
  if (systems.length === 0) return null;
  return (
    <div className="flex flex-wrap justify-center gap-3">
      {systems.map((system) => {
        const presentation = presentationFor(system.disabled ? "idle" : system.severity);
        return (
          <Link
            key={system.id}
            href={`/observability/health?issue=${system.anchor}`}
            className={`flex w-48 flex-col items-center gap-1 rounded-[var(--radius-lg,1rem)] border px-4 py-2.5 text-center shadow-[0_1px_2px_rgba(0,0,0,0.4)] transition hover:-translate-y-px ${presentation.cardClasses}`}
          >
            <span className="flex flex-wrap items-center justify-center gap-1.5 text-sm font-semibold text-dash-fg">
              {system.name}
              {system.running && <RunningBadge startedAt={system.running.startedAt} runId={system.running.runId} />}
            </span>
            <span className="text-xs text-dash-muted">{system.issue ? system.issue.diagnosis : system.disabled ? presentation.label : "No action needed."}</span>
          </Link>
        );
      })}
    </div>
  );
}
