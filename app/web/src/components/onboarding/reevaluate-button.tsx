"use client";

// Re-evaluate action of a posting (Taiga Story #615 / Task #649): asks the governed API to open ONE case; the fetch goes
// through the provider lane and the identity guard. A repeated click reuses the open case. Never assumes success: it shows
// what the API answered, and lists the posting's cases from GET /retrieval-retry/rechecks.
import { useCallback, useEffect, useState } from "react";
import { fetchPostingRechecks, requestPostingRecheck, type ReevaluationCaseView } from "@/lib/observability";

export function ReevaluateButton({ postingId }: { postingId: number }) {
  const [cases, setCases] = useState<ReevaluationCaseView[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const r = await fetchPostingRechecks(postingId);
    setCases(r.state === "ok" ? r.data.cases : []);
  }, [postingId]);
  useEffect(() => { void load(); }, [load]);

  async function request(confirmTerminal = false) {
    setBusy(true);
    const r = await requestPostingRecheck(postingId, "manual", confirmTerminal);
    setNote(
      r.state === "ok" ? (r.created ? "Re-evaluation queued in the provider lane." : "A re-evaluation of this posting is already open.")
      : r.reason === "terminal_needs_confirmation" ? "This posting was proven gone. Confirm to fetch it once more."
      : `Could not request re-evaluation (${r.reason}).`,
    );
    if (r.state === "error" && r.reason === "terminal_needs_confirmation") setNote("terminal");
    await load();
    setBusy(false);
  }

  return (
    <section className="mt-6" data-testid="reevaluate">
      <h2 className="text-sm font-medium text-foreground">Re-evaluate</h2>
      <p className="mt-1 text-xs text-faint">Asks for a fresh extraction through the provider lane and the identity guard. Nothing becomes eligible because of the request.</p>
      <button type="button" disabled={busy} onClick={() => void request(false)} className="mt-2 rounded-md border border-dash-border px-3 py-1.5 text-xs font-medium text-dash-fg disabled:opacity-50 max-sm:min-h-[44px]" data-testid="reevaluate-button">
        Request re-evaluation
      </button>
      {note === "terminal" ? (
        <p className="mt-2 text-xs text-dash-fg" role="status" data-testid="reevaluate-confirm">
          This posting was proven gone (expired / 404).{" "}
          <button type="button" className="underline" onClick={() => void request(true)} data-testid="reevaluate-confirm-button">Confirm one more fetch</button>
        </p>
      ) : note ? <p className="mt-2 text-xs text-dash-fg" role="status" data-testid="reevaluate-note">{note}</p> : null}
      {cases === null && <p className="mt-2 text-xs text-dash-muted">Loading cases…</p>}
      {cases !== null && cases.length === 0 && <p className="mt-2 text-xs text-dash-muted" data-testid="reevaluate-none">No re-evaluation case for this posting.</p>}
      {cases !== null && cases.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs" data-testid="reevaluate-cases">
          {cases.map((c) => <li key={c.id}>{c.condition} · {c.status}{c.outcome ? ` → ${c.outcome}` : ""}</li>)}
        </ul>
      )}
    </section>
  );
}
