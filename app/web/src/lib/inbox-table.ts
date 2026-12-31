// Pure sort/label logic for the Pipeline inbox table. Framework-free so it is
// cheap to unit test; the table component only wires it to clicks and rows.

import { SENIORITY_LABEL, seniorityFromTitle } from "./inbox.ts";
import { DASH_ROW_HOVER_CLASS } from "./dashboard-card.ts";

export type InboxSortKey = "company" | "role" | "location" | "date" | "score" | "source";
export type InboxSortDir = "asc" | "desc";
export type InboxSort = { key: InboxSortKey; dir: InboxSortDir } | null;

/** Default order: most recent postings first. */
export const DEFAULT_INBOX_SORT: InboxSort = { key: "date", dir: "desc" };

/** Header click cycle for one column: ascending -> descending -> unsorted -> ascending. */
export function nextInboxSort(current: InboxSort, key: InboxSortKey): InboxSort {
  if (!current || current.key !== key) return { key, dir: "asc" };
  return current.dir === "asc" ? { key, dir: "desc" } : null;
}

export function isDefaultInboxSort(sort: InboxSort): boolean {
  return !!sort && sort.key === "date" && sort.dir === "desc";
}

export type SortableRow = {
  company: string;
  role: string;
  location?: string;
  /** ISO date (YYYY-MM-DD) the posting was published/first seen; missing sorts last. */
  postedAt?: string;
  /** Score shown in the table (numeric); null/undefined sorts last. */
  score?: number | null;
  /** Human label of the source column. */
  source: string;
};

function text(row: SortableRow, key: "company" | "role" | "location" | "source"): string {
  return (row[key] ?? "").trim();
}

/**
 * Stable sort. Empty values (missing company/location/date/score) always go last,
 * in both directions, so ordering never pretends a missing value is "smallest".
 * `sort === null` returns the rows in their incoming (API) order.
 */
export function sortInboxRows<T>(rows: readonly T[], pick: (row: T) => SortableRow, sort: InboxSort): T[] {
  if (!sort) return [...rows];
  const sign = sort.dir === "asc" ? 1 : -1;
  const present = (r: SortableRow): boolean => {
    if (sort.key === "date") return !!r.postedAt;
    if (sort.key === "score") return typeof r.score === "number" && Number.isFinite(r.score);
    return text(r, sort.key) !== "";
  };
  const compare = (a: SortableRow, b: SortableRow): number => {
    if (sort.key === "score") return (a.score as number) - (b.score as number);
    if (sort.key === "date") return Date.parse(`${a.postedAt}T00:00:00Z`) - Date.parse(`${b.postedAt}T00:00:00Z`);
    return text(a, sort.key).localeCompare(text(b, sort.key), undefined, { sensitivity: "base", numeric: true });
  };
  return rows
    .map((row, index) => ({ row, index, view: pick(row) }))
    .sort((x, y) => {
      const px = present(x.view);
      const py = present(y.view);
      if (px !== py) return px ? -1 : 1;
      if (!px) return x.index - y.index;
      return compare(x.view, y.view) * sign || x.index - y.index;
    })
    .map((x) => x.row);
}

/**
 * Label for a posting's `provider` as the API reports it ("workday-full",
 * "gmail:LinkedIn Job Alerts", "oraclecloud-api"). Never invents a source:
 * an absent provider is "Unknown".
 */
export function providerLabel(provider: string | undefined | null): string {
  const raw = (provider ?? "").trim();
  if (!raw) return "Unknown";
  if (raw.toLowerCase().startsWith("gmail:")) return raw.slice(6).trim() || "Alert";
  const base = raw.replace(/-(full|api)$/i, "");
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/** The human reference of a posting: its persistent id, `#7421`. The same text the API, logs and Taiga use. */
export const postingRef = (id: number): string => `#${id}`;

/** The internal page of a posting. Working with a posting happens here; leaving SCOPE is the explicit "Open the posting" action. */
export const postingHref = (id: number): string => `/postings/${id}`;

/**
 * The one row treatment of every Pipeline table (Inbox and the Rate Limit views): the whole row opens the posting; hover and
 * the selection tint are the canonical dashboard row tone (DASH_ROW_HOVER_CLASS, the one Automation Status and Health rows
 * use). One definition, so the tables cannot drift from it or from each other.
 */
export const pipelineRowClass = (selected: boolean): string =>
  `cursor-pointer transition-colors target:bg-dash-primary-bg ${selected ? "bg-dash-primary-bg/60" : DASH_ROW_HOVER_CLASS}`;

/** True when a click came from a real control inside the row, which keeps its own behavior. */
export const isRowControl = (target: EventTarget | null): boolean => !!(target as HTMLElement | null)?.closest?.("a, button, input, label, select");

/**
 * Compact seniority label for a Pipeline row, from the title-derived value the facet filters already use. Only an explicit
 * title marker counts: "mid" is the filters' fallback for any untagged engineering title, i.e. a guess, so it shows nothing.
 * Null when unknown. The original-title vs normalized-seniority model belongs to Taiga Issue #352.
 */
export function seniorityBadge(title: string): string | null {
  const s = seniorityFromTitle(title);
  return s && s !== "mid" ? SENIORITY_LABEL[s] : null;
}

/** Label of the note on a posting whose provider identity is shared with another, distinct posting (Story #382). */
export const IDENTITY_CONFLICT_LABEL = "Identity conflict with";

/**
 * The note as plain text, e.g. `Identity conflict with #3424`. Neutral on purpose: both postings were kept deliberately,
 * so it never says duplicate, error or pending merge. Null when the posting has no recorded conflict.
 */
export function identityConflictNote(conflicts: { postingId: number }[] | undefined): string | null {
  if (!conflicts || conflicts.length === 0) return null;
  return `${IDENTITY_CONFLICT_LABEL} ${conflicts.map((c) => postingRef(c.postingId)).join(", ")}`;
}
