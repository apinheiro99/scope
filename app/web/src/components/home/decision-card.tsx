"use client";

import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, X, FileText, Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { CompanyLogo } from "@/components/company-logo";
import { postedLabel, scoreNum, scorePercent, scoreTone } from "@/lib/format";
import { confirmMarkApplied } from "@/lib/mark-applied.mjs";
import type { Application } from "@/lib/scope";

// Awaiting-decision row: a scored role with no terminal status. Primary action
// opens the report (PDF + Apply live there). Skip / Applied still write status.
export function DecisionCard({ app }: { app: Application }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"" | "Applied" | "Discarded">("");
  const [done, setDone] = useState<string | null>(null);
  const score = scoreNum(app.score);
  const tone = scoreTone(app.score);

  const setStatus = async (status: "Applied" | "Discarded") => {
    setBusy(status);
    try {
      await fetch("/api/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ n: app.n, status }) });
      setDone(status);
      router.refresh();
    } catch {
      /* ignore */
    } finally {
      setBusy("");
    }
  };

  // Applied writes a real, terminal status from a single click — unlike Review
  // (navigation) and Skip (reversible-feeling discard), it must not fire on a
  // bare click. Cancelling the confirm leaves setStatus uncalled: no fetch.
  const markApplied = () => {
    if (!confirmMarkApplied(app.company, app.role, window.confirm)) return;
    setStatus("Applied");
  };

  if (done) return null;

  return (
    <Card className="flex min-w-0 flex-col gap-2.5 p-3.5">
      <div className="flex items-start gap-2.5">
        <CompanyLogo name={app.company} size={24} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">{app.company}</p>
          <p className="truncate text-[13px] text-muted">{app.role}</p>
          {app.date && <p className="text-[11px] text-faint">Evaluated {postedLabel(app.date)}</p>}
        </div>
        {Number.isFinite(score) && score > 0 && (
          <span
            className={cn(
              "shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums",
              tone === "good" ? "bg-dash-ok-bg text-dash-ok" : tone === "warn" ? "bg-dash-warn-bg text-dash-warn" : "bg-surface-hover text-muted",
            )}
          >
            {scorePercent(app.score)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        {/* Primary is the report (PDF + Apply live there). Marking Applied from
            Today skipped that path and wrote a status with no application. */}
        <a
          href={`/pipeline/${app.n}`}
          className={buttonVariants({ variant: "soft", size: "sm", className: "flex-1" })}
        >
          <FileText className="size-3.5" /> Review
        </a>
        <Button
          disabled={!!busy}
          onClick={() => setStatus("Discarded")}
          variant="outline" size="sm"
        >
          {busy === "Discarded" ? <Loader2 className="size-3.5 animate-spin" /> : <X className="size-3.5" />} Skip
        </Button>
        <Button
          disabled={!!busy}
          onClick={markApplied}
          title="Record Applied without opening the apply flow — asks for confirmation first"
          variant="outline" size="sm" className="shrink-0"
        >
          {busy === "Applied" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Check className="size-3.5 text-dash-muted transition-colors group-hover:text-dash-ok" />
          )}
          Mark applied
        </Button>
      </div>
    </Card>
  );
}
