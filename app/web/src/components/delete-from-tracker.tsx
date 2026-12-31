"use client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2, Loader2 } from "lucide-react";

// disc#9: remove a bogus tracker row (e.g. a job marked Evaluated after the CLI
// errored mid-run). Hard delete via the core write-gate (/api/tracker/delete →
// tracker.ts delete), behind a confirm. The soft option (status → Discarded) lives
// in StatusSelect and stays for real-but-passed applications.
export function DeleteFromTracker({ n }: { n: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [orphan, setOrphan] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function openConfirm() {
    setOpen(true);
    setErr("");
    setOrphan(null);
    try {
      const r = await fetch("/api/tracker/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n, dryRun: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || "This row can’t be removed.");
        return;
      }
      setOrphan(d.orphanReport ?? null);
    } catch {
      setErr("Couldn’t reach the tracker.");
    }
  }

  async function confirmDelete() {
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/tracker/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || "Delete failed.");
        setBusy(false);
        return;
      }
      // Row is gone — leave the (now-orphaned) report page for the pipeline.
      router.push("/pipeline");
      router.refresh();
    } catch {
      setErr("Delete failed.");
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button
        onClick={openConfirm}
        variant="outline" size="sm"
      >
        <Trash2 className="size-3.5" /> Remove from tracker
      </Button>
    );
  }

  return (
    <Card variant="bad" className="p-3 text-xs">
      <p className="font-medium text-foreground">Permanently remove application #{n} from your tracker?</p>
      <p className="mt-1 text-muted">
        This can’t be undone.{orphan ? ` Its report file (${orphan}) is left on disk.` : ""}
      </p>
      {err && <p className="mt-1.5 text-dash-error">{err}</p>}
      <div className="mt-2.5 flex gap-2">
        <Button
          disabled={busy}
          onClick={confirmDelete}
          variant="danger"
        >
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />} Delete
        </Button>
        <Button
          disabled={busy}
          onClick={() => setOpen(false)}
          variant="outline"
        >
          Cancel
        </Button>
      </div>
    </Card>
  );
}
