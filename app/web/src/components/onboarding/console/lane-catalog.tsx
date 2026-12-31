"use client";

// Sites: which job sites SCOPE can read, which it cannot, why, and what the user can do. Drawn from GET /onboarding/lane-catalog;
// the backend filters, counts and decides, this file only puts its answer into words.
import { Input, Select } from "@/components/ui/control";
import { Button } from "@/components/ui/button";
import { DialogShell } from "@/components/ui/dialog-shell";
import { DataTable } from "@/components/scope-ui";
import { Layers } from "lucide-react";
import { useState } from "react";
import { useScreenSnapshot } from "@/components/screen/screen-snapshot";
import type { OnboardingView } from "@/lib/screen-views";
import { runLaneAction, type LaneCatalogQuery, type LaneCatalogRow, type LaneCatalogPage, type ObservabilityResult } from "@/lib/observability";
import { Pill, Section, Tip } from "./parts";

const COLS: { key: string; label: string; tip: string }[] = [
  { key: "site", label: "Site", tip: "The job site or job-board service the posting links to." },
  { key: "status", label: "Status", tip: "Works: SCOPE reads its postings. Learning: SCOPE is still finding out how to read it. Not readable: SCOPE does not open it." },
  { key: "why", label: "Why", tip: "What the status is based on." },
  { key: "postings", label: "Postings waiting", tip: "Postings of this site still in the queue. In brackets: how many can start now." },
  { key: "actions", label: "What you can do", tip: "Try again makes SCOPE learn the site from zero. Forget removes what SCOPE knows about it; postings stay." },
];

const STATUS_PILL: Record<LaneCatalogRow["health"], string> = { ok: "works", recovering: "learning", blocked: "not_readable" };

/** One plain sentence for the status of a site. */
function explain(row: LaneCatalogRow): string {
  if (row.health === "blocked") {
    return row.reason === "site_refuses_access"
      ? "The site refuses automated reading. Its postings keep the data from the e-mail; SCOPE checks the site again every 6 hours."
      : `Blocked: ${(row.reason ?? "no reason recorded").replaceAll("_", " ")}.`;
  }
  if (row.health === "ok") return row.strategy?.kind === "recipe" ? "SCOPE learned how to read this site." : "SCOPE has built-in support for this site.";
  if (row.unresolved) return `${row.unresolved.attempts} reading ${row.unresolved.attempts === 1 ? "method" : "methods"} failed; each new posting is tried again.`;
  return "No reading method is proven yet; the next posting decides.";
}

export function LaneCatalog({ query, setQuery }: { query: LaneCatalogQuery; setQuery: (q: LaneCatalogQuery) => void }) {
  const { view, error, reload } = useScreenSnapshot<OnboardingView>();
  const page: ObservabilityResult<LaneCatalogPage> | null = view ? { state: "ok", data: view.laneCatalog } : error ? { state: "error", reason: error } : null;
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ lane: string; text: string; ok: boolean } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  // Task #888: filter / search / sort are query parameters answered by the backend (they travel in the screen snapshot request).
  const setQ = (patch: LaneCatalogQuery) => setQuery({ ...query, ...patch });

  async function act(lane: string, action: "revalidate" | "delete") {
    setBusy(`${action}:${lane}`);
    const r = await runLaneAction(lane, action);
    setNote({ lane, ok: r.state === "ok", text: r.state === "ok" ? (action === "revalidate" ? "SCOPE is learning this site again." : "Site forgotten.") : `Not done (${r.reason}).` });
    setBusy(null); setConfirm(null); setTyped("");
    void reload();
  }

  const rows = page?.state === "ok" ? page.data.rows : [];
  return (
    <Section id="lane-strategy-catalog" icon={Layers} title="Sites" subtitle="Which job sites SCOPE can read, which it cannot, and why"
      count={page?.state === "ok" ? `${page.data.total} sites` : undefined}>
      {page === null && <p className="px-4 py-6 text-xs text-dash-muted">Loading…</p>}
      {page && page.state !== "ok" && <p role="alert" className="px-4 py-6 text-xs text-dash-error" data-testid="lane-catalog-error">Could not load the sites ({page.reason}).</p>}
      <div className="flex flex-wrap items-center gap-2 px-4 pt-2 text-xs" data-testid="lane-catalog-controls">
        <input aria-label="Search sites" placeholder="Search sites" value={query.search ?? ""} onChange={(e) => setQ({ search: e.target.value })} data-testid="lane-catalog-search"
          className="px-2 py-1" />
        <Select aria-label="Status" value={query.lifecycle ?? ""} onChange={(e) => setQ({ lifecycle: e.target.value })} data-testid="lane-catalog-filter-lifecycle" className="px-2 py-1">
          <option value="">All sites</option><option value="active">Works</option><option value="discovery">Learning</option><option value="revalidating">Learning again</option><option value="blocked">Not readable</option>
        </Select>
        <Select aria-label="Sort" value={query.sort ?? "lane"} onChange={(e) => setQ({ sort: e.target.value, dir: e.target.value === "queue" ? "desc" : "asc" })} data-testid="lane-catalog-sort" className="px-2 py-1">
          <option value="lane">Name</option><option value="queue">Most postings waiting</option>
        </Select>
      </div>
      {page?.state === "ok" && (
        <DataTable
          density="compact"
          className="mt-2 max-h-96"
          data-testid="lane-catalog-table"
          scrollProps={{ "data-testid": "lane-catalog-scroll" }}
          columns={COLS.map((c) => ({ key: c.key, label: <Tip text={c.tip}>{c.label}</Tip> }))}
          empty={<span data-testid="lane-catalog-empty">No site matches. A site appears with its first posting.</span>}
        >
              {rows.map((r) => (
                <tr key={r.lane} data-testid={`lane-row-${r.lane}`}>
                  <td className="text-dash-fg"><span className="font-medium">{r.lane}</span>{r.family && <span className="block text-dash-muted">{r.family}</span>}</td>
                  <td data-testid={`lane-status-${r.lane}`}><Pill status={STATUS_PILL[r.health]} /></td>
                  <td className="text-dash-fg" data-testid={`lane-why-${r.lane}`}>{explain(r)}</td>
                  <td className="text-dash-fg" data-testid={`lane-queue-${r.lane}`}>{r.queue.total === 0 ? "None" : `${r.queue.total} (${r.queue.ready} ready)`}</td>
                  <td className="whitespace-nowrap">
                    {r.actions.filter((a) => a.available).map((a) => (
                      <Button key={a.action} variant="outline" size="sm" disabled={busy !== null} data-testid={`lane-${a.action}-${r.lane}`}
                        onClick={() => (a.action === "delete" ? (setConfirm(r.lane), setTyped("")) : void act(r.lane, "revalidate"))}
                        className="mr-2">
                        {a.action === "revalidate" ? "Try again" : "Forget"}
                      </Button>
                    ))}
                    {note?.lane === r.lane && <span role="status" className={`block ${note.ok ? "text-dash-fg" : "text-dash-error"}`} data-testid={`lane-note-${r.lane}`}>{note.text}</span>}
                  </td>
                </tr>
              ))}
        </DataTable>
      )}
      {confirm && (
        <DialogShell title={`Forget ${confirm}?`} onClose={() => { setConfirm(null); setTyped(""); }}>
          <div data-testid="lane-delete-dialog">
            <p className="text-xs text-dash-muted">This removes everything SCOPE learned about the site. Postings stay; the next one starts from zero. Type the site name to confirm.</p>
            <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type the site name to confirm" data-testid="lane-delete-input" className="mt-3 w-full px-2 py-1 text-sm" />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => { setConfirm(null); setTyped(""); }} data-testid="lane-delete-cancel">Cancel</Button>
              <Button variant="danger" size="sm" disabled={typed !== confirm || busy !== null} onClick={() => void act(confirm, "delete")} data-testid="lane-delete-confirm">Forget site</Button>
            </div>
          </div>
        </DialogShell>
      )}
    </Section>
  );
}
