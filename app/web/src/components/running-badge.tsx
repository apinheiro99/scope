// Shared "Running" indicator for a real, backend-confirmed job run in
// progress (Taiga #400/#401) — never shown from a clock/schedule guess.
// Used on Dashboard's hero pill row, the Automation status card, Health's
// monitored-systems table, and Config's Operational Schedules row, so the
// three surfaces show the same signal with the same visual language.
import { Badge } from "@/components/ui/badge";
import { humanizeTimestamp } from "@/lib/format-time";

export function RunningBadge({ startedAt, runId }: { startedAt?: string | null; runId?: string | null }) {
  const title = [startedAt ? `Running since ${humanizeTimestamp(startedAt)}` : "Running", runId ? `Run ID: ${runId}` : null]
    .filter(Boolean)
    .join(" — ");
  return <Badge tone="info" dot title={title} className="shrink-0">Running</Badge>;
}

export function runningSinceLabel(startedAt?: string | null): string {
  return startedAt ? `Running since ${humanizeTimestamp(startedAt)}` : "Running";
}
