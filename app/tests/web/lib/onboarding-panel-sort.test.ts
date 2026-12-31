// Taiga Story #668: 3-state column sort used by the Onboarding tables (asc -> desc -> original order).
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextSort, sortRows } from "../../../web/src/components/onboarding/panel-sort.ts";

test("click cycle is asc, desc, then back to the original order; a new column starts at asc", () => {
  let s = { key: null as string | null, dir: "asc" as const } as { key: string | null; dir: "asc" | "desc" };
  s = nextSort(s, "held"); assert.deepEqual(s, { key: "held", dir: "asc" });
  s = nextSort(s, "held"); assert.deepEqual(s, { key: "held", dir: "desc" });
  s = nextSort(s, "held"); assert.equal(s.key, null);
  s = nextSort({ key: "held", dir: "desc" }, "name"); assert.deepEqual(s, { key: "name", dir: "asc" });
});

test("sortRows orders numbers and strings, keeps nulls last, and leaves the original order when unsorted", () => {
  const rows = [{ n: "b", v: 2 }, { n: "a", v: null }, { n: "c", v: 1 }];
  const val = (r: { n: string; v: number | null }, k: string) => (k === "v" ? r.v : r.n);
  assert.deepEqual(sortRows(rows, { key: null, dir: "asc" }, val).map((r) => r.n), ["b", "a", "c"]);
  assert.deepEqual(sortRows(rows, { key: "v", dir: "asc" }, val).map((r) => r.n), ["c", "b", "a"]);
  assert.deepEqual(sortRows(rows, { key: "v", dir: "desc" }, val).map((r) => r.n), ["b", "c", "a"]);
  assert.deepEqual(sortRows(rows, { key: "n", dir: "asc" }, val).map((r) => r.n), ["a", "b", "c"]);
});
