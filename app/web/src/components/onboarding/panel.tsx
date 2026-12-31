"use client";

// Shared Onboarding panel chrome (Taiga Story #668): a compact collapsible section with a contextual help/glossary line in its
// header, plus a 3-state column sort (ascending -> descending -> original order) for the tables inside panels.
import { useEffect, useState, type ReactNode } from "react";
import { nextSort, type SortState } from "./panel-sort";

export { sortRows, nextSort, type SortState } from "./panel-sort";

export function Panel({ id, title, help, defaultOpen = false, children }: { id: string; title: string; help: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  // A console shortcut links here with #<id>: open the panel (and its Diagnostics disclosure) so the target is visible.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => {
      if (window.location.hash !== `#${id}`) return;
      setOpen(true);
      const d = document.getElementById("onboarding-diagnostics");
      if (d instanceof HTMLDetailsElement) d.open = true;
      document.getElementById(id)?.scrollIntoView({ block: "start" });
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [id]);
  return (
    <section id={id} className="card-surface mt-4 rounded-[var(--radius-lg,1rem)] border" aria-labelledby={`${id}-title`}>
      <div className="flex items-start gap-2 border-b border-dash-border px-3 py-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls={`${id}-body`} data-testid={`${id}-toggle`}
          className="mt-0.5 w-4 shrink-0 text-xs text-dash-muted" aria-label={`${open ? "Collapse" : "Expand"} ${title}`}>{open ? "▾" : "▸"}</button>
        <div className="min-w-0">
          <h2 id={`${id}-title`} className="text-sm font-semibold text-dash-fg">{title}</h2>
          <p className="mt-0.5 text-xs text-dash-muted" data-testid={`${id}-help`}>{help}</p>
        </div>
      </div>
      <div id={`${id}-body`} hidden={!open}>{children}</div>
    </section>
  );
}

export function useSort(): [SortState, (key: string) => void] {
  const [sort, setSort] = useState<SortState>({ key: null, dir: "asc" });
  return [sort, (key) => setSort((s) => nextSort(s, key))];
}

/** A sortable header cell: sticky inside a scroll container, with an arrow for the active direction. */
export function SortTh({ label, k, sort, onSort, className = "pr-3", title }: { label: string; k: string; sort: SortState; onSort: (k: string) => void; className?: string; title?: string }) {
  const active = sort.key === k;
  return (
    <th className={`sticky top-0 z-10 bg-dash-card py-1 ${className}`} aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => onSort(k)} data-testid={`sort-${k}`} title={title} className="uppercase tracking-wide">
        {label}{active ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
      </button>
    </th>
  );
}
