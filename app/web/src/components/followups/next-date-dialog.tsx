"use client";

import { DialogShell } from "@/components/ui/dialog-shell";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { Loader2, Pin, PinOff } from "lucide-react";
import { systemISODate, type CadenceEntry } from "@/lib/followups";
import { addDays } from "@/lib/system-clock";
import { cn } from "@/lib/cn";

/** Today in the system timezone + N calendar days, as YYYY-MM-DD. */
function plusDays(n: number): string {
  return addDays(systemISODate(), n);
}

// Pin a custom NEXT follow-up date for one application — overrides the
// computed cadence (even revives a cold one) until a follow-up is logged after
// the pin, which resumes the normal schedule. POST/DELETE /api/followups/override.
export function NextDateDialog({
  entry,
  onClose,
  onChanged,
}: {
  entry: CadenceEntry;
  onClose: () => void;
  onChanged: () => void;
}) {
  const today = systemISODate();
  const [date, setDate] = useState(() =>
    entry.nextFollowupDate && entry.nextFollowupDate > today ? entry.nextFollowupDate : plusDays(3),
  );
  const [busy, setBusy] = useState<"set" | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const call = async (method: "POST" | "DELETE", body: Record<string, unknown>, kind: "set" | "clear") => {
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch("/api/followups/override", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(typeof j.error === "string" ? j.error : "Could not update the pin.");
        setBusy(null);
        return;
      }
      onChanged();
      onClose();
    } catch {
      setError("Could not update the pin.");
      setBusy(null);
    }
  };

  const inputCls =
    "w-full rounded-md border border-border bg-surface/60 px-3 py-2 text-sm outline-none transition-colors placeholder:text-faint focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40";

  return (
    <DialogShell title={`Pin next follow-up: ${entry.company}`} onClose={onClose}>
      <p className="text-sm text-muted">
        {entry.role} <span className="text-faint">(#{entry.num})</span>
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void call("POST", { appNum: entry.num, date }, "set");
        }}
        className="mt-4 space-y-3"
      >
        <label className="block text-xs font-medium text-muted">
          Next follow-up date
          <input type="date" required value={date} min={today} onChange={(e) => setDate(e.target.value)} className={cn(inputCls, "mt-1")} />
        </label>
        <div className="flex gap-2">
          {[3, 7, 14].map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setDate(plusDays(n))}
              className={cn(
                "rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium transition-colors hover:bg-surface-hover",
                date === plusDays(n) && "border-brand/50 bg-brand-soft text-brand-text",
              )}
            >
              +{n} days
            </button>
          ))}
        </div>
        <p className="text-xs leading-relaxed text-faint">
          Overrides the computed schedule until you log a follow-up, which resumes the normal cadence.
        </p>
        {error && <p className="text-xs text-dash-error">{error}</p>}
        <div className="flex items-center justify-end gap-2 pt-1">
          {entry.nextOverride && (
            <Button
              disabled={busy !== null}
              onClick={() => void call("DELETE", { appNum: entry.num }, "clear")}
              variant="ghost" size="sm" className="mr-auto"
              title={`Currently pinned to ${entry.nextOverride}`}
            >
              {busy === "clear" ? <Loader2 className="size-3.5 animate-spin" /> : <PinOff className="size-3.5" />} Clear pin
            </Button>
          )}
          <Button onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy !== null}
            variant="primary"
          >
            {busy === "set" ? <Loader2 className="size-3.5 animate-spin" /> : <Pin className="size-3.5" />} Pin date
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
