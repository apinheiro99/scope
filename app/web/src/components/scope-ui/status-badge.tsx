import { Badge, type BadgeTone } from "@/components/ui/badge";
import { presentationFor, type CanonicalStatus, type RawStatus } from "@/lib/status-canon";

const TONE: Record<CanonicalStatus, BadgeTone> = {
  critical: "bad",
  attention: "warn",
  healthy: "good",
  unknown: "info",
  disabled: "muted",
};

/**
 * The single canonical status badge — Critical / Attention / Healthy /
 * Unknown / Disabled, in the approved palette. Every status surface (Health,
 * Config, Dashboard) renders through this component and
 * lib/status-canon.ts's presentationFor() instead of a locally-invented
 * color/label. "idle" = disabled by configuration: neutral, never Healthy.
 */
export function StatusBadge({ status, size = "md", className }: { status: RawStatus; size?: "md" | "sm"; className?: string }) {
  const p = presentationFor(status);
  return (
    <Badge tone={TONE[p.key]} size={size} icon={p.Icon} className={className} data-status={p.key}>
      {p.label}
    </Badge>
  );
}
