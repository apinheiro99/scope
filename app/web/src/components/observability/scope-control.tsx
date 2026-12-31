"use client";

import { useState } from "react";
import { Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { postRuntimeControl } from "@/lib/observability";
import { SCENARIO_TITLE, canStart, canStop, errorText, holderText, scenarioOf, startPreview, type RcModel } from "@/lib/runtime-control-view";
import { showToast } from "@/lib/toast";

/** Turns every worker off at once, and back on as they were. While a Stop or a Start is under way it says what is still pending. */
export function ScopeControl({ model, onChanged }: { model: RcModel; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const scenario = scenarioOf(model);
  const preview = startPreview(model);

  async function act(action: "stop" | "start") {
    setBusy(true);
    setConfirming(false);
    showToast(action === "stop" ? "Stopping…" : "Starting…", "busy");
    const result = await postRuntimeControl(action);
    if (result.state === "ok") showToast(action === "stop" ? "Stop accepted: the workers are finishing" : "Workers started");
    else showToast(`Could not ${action}: ${result.reason}`, "error");
    await onChanged();
    setBusy(false);
  }

  return (
    <div data-testid="scope-control" data-scope-state={model.scope.state} className="flex flex-col items-end gap-1.5 text-xs text-muted">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {confirming ? (
          <span data-testid="stop-confirm" className="flex flex-wrap items-center gap-2">
            Work under way finishes first. Stop every worker?
            <Button variant="danger" size="sm" onClick={() => void act("stop")}>Confirm stop</Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>Keep running</Button>
          </span>
        ) : (
          <>
            {canStop(model) && (
              <Button variant="danger-outline" size="sm" disabled={busy} onClick={() => setConfirming(true)} data-testid="stop-scope">
                <Square className="size-3.5" aria-hidden /> Stop all
              </Button>
            )}
            {canStart(model) && (
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void act("start")} data-testid="start-scope">
                <Play className="size-3.5" aria-hidden /> Start all
              </Button>
            )}
          </>
        )}
      </div>
      {scenario !== "running" && (
        <p role="status" data-testid="scope-progress">
          SCOPE {SCENARIO_TITLE[scenario]}.
          {scenario === "stop_in_progress" && ` ${model.summary.inFlight} in progress.`}
          {canStart(model) && ` Start turns ${preview.restore.length} back on.`}
          {preview.operatorChanged.length > 0 && ` Changed since the stop and kept: ${preview.operatorChanged.join(", ")}.`}
        </p>
      )}
      {model.stop?.error && <p role="alert" className="text-dash-error">{errorText(model.stop.error)}</p>}
      {scenario !== "running" && model.externalHolders.holders.map((h) => <p key={h.pid} data-testid="external-holder">Another program is using the database: {holderText(h)}</p>)}
    </div>
  );
}
