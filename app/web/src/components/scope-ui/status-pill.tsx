import { Badge, type BadgeTone } from "@/components/ui/badge";

/**
 * Canonical runtime-state vocabulary shared by every status surface.
 * Never repurpose these — see docs "State semantics": ok = reached with
 * usable data, no_data = reached but empty, error = subsystem failure,
 * unreachable = could not be contacted. `attention`/`unknown` extend the
 * set for UI-only nuance (e.g. "needs a decision") without touching the
 * four canonical runtime states.
 */
export type Status = "ok" | "no_data" | "error" | "unreachable" | "attention" | "unknown";

const TONE: Record<Status, BadgeTone> = {
  ok: "good",
  no_data: "muted",
  error: "bad",
  unreachable: "warn",
  attention: "warn",
  unknown: "info",
};

const LABEL: Record<Status, string> = {
  ok: "ok",
  no_data: "no_data",
  error: "error",
  unreachable: "unreachable",
  attention: "attention",
  unknown: "unknown",
};

export function StatusPill({
  status,
  label,
  className,
}: {
  status: Status;
  label?: string;
  className?: string;
}) {
  return (
    <Badge tone={TONE[status]} size="md" dot className={className}>
      {label ?? LABEL[status]}
    </Badge>
  );
}
