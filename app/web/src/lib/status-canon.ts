// Canonical status vocabulary shared by every SCOPE status surface
// (Dashboard, Health, Automation Status, Recent Activity preview badge).
// Never render "Error"/"OK" as a final visual label — always through this
// four-state mapping. See docs/ARCHITECTURE.md#web-design-system "State semantics".
import { AlertCircle, AlertTriangle, CheckCircle2, HelpCircle, PowerOff, type LucideIcon } from "lucide-react";

export type CanonicalSeverity = "critical" | "attention" | "healthy" | "unknown";

// Every raw status word used anywhere in the app maps to exactly one of the
// four canonical states below.
export type RawStatus = "ok" | "attention" | "error" | "unknown" | "idle";

export function toCanonical(status: RawStatus): CanonicalSeverity {
  switch (status) {
    case "error":
      return "critical";
    case "attention":
      return "attention";
    case "unknown":
      return "unknown";
    case "ok":
    case "idle":
      return "healthy";
  }
}

export const SEVERITY_LABEL: Record<CanonicalSeverity, string> = {
  critical: "Critical",
  attention: "Attention",
  healthy: "Healthy",
  unknown: "Unknown",
};

export const SEVERITY_ICON: Record<CanonicalSeverity, LucideIcon> = {
  critical: AlertCircle,
  attention: AlertTriangle,
  healthy: CheckCircle2,
  unknown: HelpCircle,
};

// text + background + border, verbatim from the approved palette.
export const SEVERITY_CLASSES: Record<CanonicalSeverity, string> = {
  critical: "text-[var(--error)] bg-[var(--error-bg)] border-[var(--error-border)]",
  attention: "text-[var(--attention)] bg-[var(--attention-bg)] border-[var(--attention-border)]",
  healthy: "text-[var(--ok)] bg-[var(--ok-bg)] border-[var(--ok-border)]",
  unknown: "text-[var(--unknown)] bg-[var(--unknown-bg)] border-[var(--unknown-border)]",
};

// bg + border only (no text color) — for containers that hold their own
// text-colored children (e.g. a card with a neutral title + a StatusBadge),
// where applying the full text-color from SEVERITY_CLASSES would fight the
// child's own coloring.
export const SEVERITY_CARD_CLASSES: Record<CanonicalSeverity, string> = {
  critical: "bg-[var(--error-bg)] border-[var(--error-border)]",
  attention: "bg-[var(--attention-bg)] border-[var(--attention-border)]",
  healthy: "bg-[var(--ok-bg)] border-[var(--ok-border)]",
  unknown: "bg-[var(--unknown-bg)] border-[var(--unknown-border)]",
};

export const SEVERITY_DOT: Record<CanonicalSeverity, string> = {
  critical: "bg-[var(--error)]",
  attention: "bg-[var(--attention)]",
  healthy: "bg-[var(--ok)]",
  unknown: "bg-[var(--unknown)]",
};

// "Disabled" is deliberately NOT a fifth severity: a system turned off by
// configuration is not monitored, so it is neither Healthy nor a problem and
// never takes part in worstSeverity(). It is a neutral presentation only.
export const DISABLED_LABEL = "Disabled";
export const DISABLED_ICON: LucideIcon = PowerOff;
export const DISABLED_CLASSES = "text-dash-muted bg-dash-neutral-bg border-dash-border";
export const DISABLED_CARD_CLASSES = "bg-dash-neutral-bg border-dash-border";

// Single presentation lookup for every status surface (StatusBadge, Dashboard
// strip, Health table/drawer, Config table). Raw backend/derived status in,
// label + icon + classes out — no surface keeps its own map. "idle" (disabled
// by configuration) resolves to the neutral Disabled presentation, never to
// Healthy; every other raw word goes through toCanonical().
export type CanonicalStatus = CanonicalSeverity | "disabled";

export type StatusPresentation = {
  key: CanonicalStatus;
  label: string;
  Icon: LucideIcon;
  /** text + bg + border */
  classes: string;
  /** bg + border only */
  cardClasses: string;
  dot: string;
};

export function presentationFor(status: RawStatus): StatusPresentation {
  if (status === "idle") {
    return { key: "disabled", label: DISABLED_LABEL, Icon: DISABLED_ICON, classes: DISABLED_CLASSES, cardClasses: DISABLED_CARD_CLASSES, dot: "bg-dash-muted" };
  }
  const severity = toCanonical(status);
  return {
    key: severity,
    label: SEVERITY_LABEL[severity],
    Icon: SEVERITY_ICON[severity],
    classes: SEVERITY_CLASSES[severity],
    cardClasses: SEVERITY_CARD_CLASSES[severity],
    dot: SEVERITY_DOT[severity],
  };
}

// Worst-first priority for a single global severity across many statuses —
// used to pick the hero glow tone. Critical > Attention > Unknown > Healthy.
const PRIORITY: CanonicalSeverity[] = ["critical", "attention", "unknown", "healthy"];

export function worstSeverity(statuses: CanonicalSeverity[]): CanonicalSeverity {
  for (const level of PRIORITY) {
    if (statuses.includes(level)) return level;
  }
  return "healthy";
}
