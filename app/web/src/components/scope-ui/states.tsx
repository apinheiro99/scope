import { AlertTriangle, Ban, Inbox } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * Honest-state trio for runtime panels — never fabricate a value when a
 * subsystem has nothing, failed, or can't be reached. Each renders the same
 * shape (icon + message) so panels stay visually consistent regardless of
 * which state fired.
 */
function StateRow({
  icon: Icon,
  tone,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  tone: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex items-start gap-2 text-sm", tone)}>
      <Icon className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

export function NoDataState({ reason }: { reason?: string }) {
  return (
    <StateRow icon={Inbox} tone="text-[var(--no-data,var(--muted))]">
      No data{reason ? ` — ${reason}` : ""}
    </StateRow>
  );
}

export function ErrorState({ reason }: { reason?: string }) {
  return (
    <StateRow icon={AlertTriangle} tone="text-[var(--error,#fca5a5)]">
      {reason ?? "Error"}
    </StateRow>
  );
}

export function UnreachableState({ reason }: { reason?: string }) {
  return (
    <StateRow icon={Ban} tone="text-[var(--unreachable,#ff9a1f)]">
      Unreachable{reason ? ` — ${reason}` : ""}
    </StateRow>
  );
}

/** Generic empty-state for lists/tables with no rows (not a runtime failure). */
export function EmptyState({ message = "Nothing here yet." }: { message?: string }) {
  return <p className="text-sm text-muted">{message}</p>;
}
