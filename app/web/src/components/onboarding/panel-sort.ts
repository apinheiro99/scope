// Pure 3-state column sort for Onboarding tables (Taiga Story #668): asc -> desc -> original order.
export type SortDir = "asc" | "desc";
export interface SortState { key: string | null; dir: SortDir }

/** Click cycle on one column: asc -> desc -> back to the original order. A different column starts at asc. */
export function nextSort(cur: SortState, key: string): SortState {
  if (cur.key !== key) return { key, dir: "asc" };
  if (cur.dir === "asc") return { key, dir: "desc" };
  return { key: null, dir: "asc" };
}

export function sortRows<T>(rows: T[], sort: SortState, value: (row: T, key: string) => string | number | null): T[] {
  if (sort.key === null) return rows;
  const k = sort.key, sign = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a, k), y = value(b, k);
    if (x === y) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sign;
  });
}
