"use client";

// Operational views of the retrieval retry queue inside the Pipeline (Taiga SCOPE Story #495, Task #500, ADR-0062):
// RATE LIMITED, UNVERIFIABLE, MISMATCH and EXPIRED. Rows, counters and the "can this be deleted" answer come from the
// Observability API; this component holds no rule. Retry now only schedules an attempt in the queue (the worker still
// observes each posting's own next retry time); Delete always asks for a confirmation that names how many postings it removes.
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, DataTable, type TableColumn } from "@/components/scope-ui";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { DialogShell } from "@/components/ui/dialog-shell";
import { humanizeTimestamp } from "@/lib/format-time";
import { isRowControl, pipelineRowClass, postingHref } from "@/lib/inbox-table";
import {
  deleteRetrievalPostings,
  retryRetrievalNow,
  sendRetrievalToOnboarding,
  type RetrievalItem,
  type RetrievalView,
} from "@/lib/maintenance";

const REFUSAL: Record<string, string> = {
  protected_application: "has an application",
  protected_identity_conflict: "is part of an identity conflict",
  not_in_retrieval_queue: "is not in the retrieval queue",
  posting_not_found: "no longer exists",
};

const EMPTY: Record<RetrievalView, string> = {
  rate_limited: "Nothing is waiting on a rate limit.",
  unverifiable: "Nothing is unverifiable.",
  mismatch: "No posting was found to be another job.",
  expired: "No posting is kept as expired.",
};

const hasReason = (view: RetrievalView) => view === "unverifiable" || view === "mismatch" || view === "expired";

function columnsFor(view: RetrievalView): TableColumn[] {
  return [
    { key: "select", label: "Select", hideLabel: true, className: "w-8" },
    { key: "posting", label: "Posting" },
    { key: "provider", label: "Provider" },
    ...(hasReason(view) ? [{ key: "reason", label: "Reason" }] : []),
    ...(view === "expired" ? [{ key: "certainty", label: "Certainty" }] : []),
    { key: "attempts", label: "Attempts" },
    { key: "last-attempt", label: "Last attempt" },
    ...(view === "rate_limited" ? [{ key: "last-status", label: "Last status" }, { key: "next-retry", label: "Next retry" }] : []),
    { key: "actions", label: "Actions" },
  ];
}

/** Retry applies where a retrieval can be attempted again. */
const canRetry = (i: RetrievalItem) => i.status === "pending" || i.status === "unverifiable" || i.status === "mismatch";

/** The rows of the selected view arrive in the Pipeline screen snapshot (`snapshot.view` says which view they belong to); actions re-read it through `onChanged`. */
export type RetrievalSnapshotItems = { view: RetrievalView; items: RetrievalItem[] };

export function RetrievalQueueTable({ view, snapshot, error, onChanged }: { view: RetrievalView; snapshot: RetrievalSnapshotItems | null; error: string | null; onChanged: () => Promise<void> }) {
  const items = snapshot && snapshot.view === view ? snapshot.items : null;
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<number[] | null>(null);
  const router = useRouter();
  // Same as the Inbox: a click anywhere on the row opens the posting; real controls keep their own behavior.
  const openDetail = (e: React.MouseEvent, id: number) => {
    if (isRowControl(e.target)) return;
    router.push(postingHref(id));
  };

  // A posting that left the view is no longer selectable.
  useEffect(() => {
    if (items) setSelected((prev) => new Set([...prev].filter((id) => items.some((i) => i.postingId === id))));
  }, [items]);
  useEffect(() => {
    setSelected(new Set());
    setNotice(null);
  }, [view]);

  const byId = useMemo(() => new Map((items ?? []).map((i) => [i.postingId, i])), [items]);
  const selectedIds = [...selected];
  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function retry(ids: number[]) {
    setBusy(true);
    setNotice(null);
    const r = await retryRetrievalNow(ids);
    setBusy(false);
    if (r.state !== "ok") setNotice(`Retry not scheduled: ${r.reason}`);
    else setNotice(`${r.data.requeued.length} retrieval(s) scheduled for the next worker cycle${r.data.skipped.length ? `; ${r.data.skipped.length} skipped (not retryable)` : ""}.`);
    await onChanged();
  }

  // Expired review: the PO opened the posting and it is alive, so it goes back to onboarding (held), never deleted.
  async function sendBack(ids: number[]) {
    setBusy(true);
    setNotice(null);
    const r = await sendRetrievalToOnboarding(ids);
    setBusy(false);
    if (r.state !== "ok") setNotice(`Not sent: ${r.reason}`);
    else setNotice(`${r.data.sent.length} posting(s) sent to onboarding${r.data.refused.length ? `; ${r.data.refused.length} refused` : ""}.`);
    setSelected(new Set());
    await onChanged();
  }

  async function remove(ids: number[]) {
    setBusy(true);
    setNotice(null);
    const r = await deleteRetrievalPostings(ids);
    setBusy(false);
    setConfirm(null);
    if (r.state !== "ok") setNotice(`Not deleted: ${r.reason}`);
    else {
      const refused = r.data.refused.map((x) => `#${x.postingId} ${REFUSAL[x.reason] ?? x.reason}`);
      setNotice(`${r.data.deleted.length} posting(s) deleted${refused.length ? `; kept: ${refused.join(", ")}` : ""}.`);
    }
    setSelected(new Set());
    await onChanged();
  }

  if (error && !items) return <p className="mt-4 text-sm text-dash-muted">Retrieval queue unavailable: {error}</p>;
  if (!items) return <p className="mt-4 text-sm text-dash-muted">Loading…</p>;

  const showNext = view === "rate_limited";
  const retryable = selectedIds.filter((id) => byId.get(id) && canRetry(byId.get(id)!));

  return (
    <div className="mt-4" data-testid={`retrieval-view-${view}`}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {view !== "expired" ? (
          <Button variant="outline" size="sm" disabled={busy || retryable.length === 0} onClick={() => void retry(retryable)}>
            Retry selected{retryable.length ? ` (${retryable.length})` : ""}
          </Button>
        ) : null}
        {view === "expired" ? (
          <Button variant="outline" size="sm" disabled={busy || selectedIds.length === 0} onClick={() => void sendBack(selectedIds)}>
            Send to onboarding{selectedIds.length ? ` (${selectedIds.length})` : ""}
          </Button>
        ) : null}
        <Button variant="outline" size="sm" disabled={busy || selectedIds.length === 0} onClick={() => setConfirm(selectedIds)}>
          Delete selected{selectedIds.length ? ` (${selectedIds.length})` : ""}
        </Button>
        {notice ? <span role="status" className="text-xs text-dash-muted">{notice}</span> : null}
      </div>

      {items.length === 0 ? (
        <Card variant="dashed" className="px-6 py-12 text-center">
          <p className="font-display text-lg">{EMPTY[view]}</p>
        </Card>
      ) : (
        <Card className="p-0">
          <DataTable columns={columnsFor(view)} tableClassName="min-w-[56rem]">
              {items.map((i) => (
                <tr key={i.postingId} data-testid="retrieval-row" data-posting-id={i.postingId} onClick={(e) => openDetail(e, i.postingId)} className={pipelineRowClass(selected.has(i.postingId))}>
                  <td>
                    <input type="checkbox" aria-label={`Select posting ${i.postingId}`} checked={selected.has(i.postingId)} onChange={() => toggle(i.postingId)} className="size-4 accent-brand max-sm:min-h-[44px] max-sm:min-w-[24px]" />
                  </td>
                  <td>
                    <span className="font-medium text-foreground">#{i.postingId} · {i.title}</span>
                    <div className="text-xs text-muted">{i.company || "—"}</div>
                  </td>
                  <td className="whitespace-nowrap text-muted">{i.provider}</td>
                  {hasReason(view) ? (
                    <td className="text-muted">
                      {i.reason ?? i.failureClass}
                      {i.retryExhausted ? <Badge size="sm" className="ml-2">retry exhausted</Badge> : null}
                    </td>
                  ) : null}
                  {view === "expired" ? (
                    <td className="whitespace-nowrap tabular-nums text-muted" title={i.certaintyBasis ?? undefined}>
                      {i.certainty === null ? "—" : `${i.certainty}%`}
                      {i.recheckNextAt ? <div className="text-xs" data-testid="recheck-next">recheck {humanizeTimestamp(i.recheckNextAt)}{i.recheckCount > 0 ? ` · ${i.recheckCount} done` : ""}</div> : null}
                    </td>
                  ) : null}
                  <td className="tabular-nums text-muted">{i.attemptCount}</td>
                  <td className="whitespace-nowrap text-muted">{i.lastAttemptAt ? humanizeTimestamp(i.lastAttemptAt) : "—"}</td>
                  {view === "rate_limited" ? <td className="whitespace-nowrap text-muted">{i.httpStatus ? `HTTP ${i.httpStatus}` : i.reason ?? "—"}</td> : null}
                  {showNext ? <td className="whitespace-nowrap text-muted">{i.nextRetryAt ? humanizeTimestamp(i.nextRetryAt) : "—"}</td> : null}
                  <td className="whitespace-nowrap">
                    <div className="flex gap-2">
                      {canRetry(i) ? (
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => void retry([i.postingId])}>Retry now</Button>
                      ) : null}
                      {view === "expired" ? (
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => void sendBack([i.postingId])}>Send to onboarding</Button>
                      ) : null}
                      <Button variant="outline" size="sm"
                        disabled={busy || !i.deletable}
                        title={i.deletable ? undefined : "This posting has an application or an identity conflict, so it cannot be deleted here."}
                        onClick={() => setConfirm([i.postingId])}
                      >
                        Delete
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
          </DataTable>
        </Card>
      )}

      {confirm ? (
        <DialogShell title={`Delete ${confirm.length} posting${confirm.length === 1 ? "" : "s"}?`} onClose={() => setConfirm(null)}>
          <div className="space-y-3 text-sm text-dash-fg">
            <p>
              You are about to delete <strong>{confirm.length}</strong> posting{confirm.length === 1 ? "" : "s"} and their sources, facts and scores. This cannot be undone.
              A posting with an application or an identity conflict is refused and kept.
            </p>
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <Button onClick={() => setConfirm(null)} variant="outline">Cancel</Button>
            <Button onClick={() => void remove(confirm)} disabled={busy} variant="danger">
              Delete {confirm.length} posting{confirm.length === 1 ? "" : "s"}
            </Button>
          </div>
        </DialogShell>
      ) : null}
    </div>
  );
}
