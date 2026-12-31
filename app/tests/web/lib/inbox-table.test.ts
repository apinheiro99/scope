// Run: node --test tests/lib/inbox-table.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_INBOX_SORT,
  isDefaultInboxSort,
  nextInboxSort,
  providerLabel,
  sortInboxRows,
  type SortableRow,
} from "../../../web/src/lib/inbox-table.ts";

const row = (id: string, o: Partial<SortableRow> = {}): SortableRow & { id: string } => ({
  id,
  company: "",
  role: "",
  source: "Workday",
  ...o,
});
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const pick = (r: SortableRow) => r;

test("header click cycles ascending -> descending -> unsorted -> ascending", () => {
  let s = nextInboxSort(null, "company");
  assert.deepEqual(s, { key: "company", dir: "asc" });
  s = nextInboxSort(s, "company");
  assert.deepEqual(s, { key: "company", dir: "desc" });
  s = nextInboxSort(s, "company");
  assert.equal(s, null);
  assert.deepEqual(nextInboxSort(s, "company"), { key: "company", dir: "asc" });
});

test("clicking another column starts that column at ascending", () => {
  assert.deepEqual(nextInboxSort({ key: "company", dir: "desc" }, "score"), { key: "score", dir: "asc" });
});

test("default sort is most recent date first", () => {
  assert.deepEqual(DEFAULT_INBOX_SORT, { key: "date", dir: "desc" });
  assert.equal(isDefaultInboxSort(DEFAULT_INBOX_SORT), true);
  assert.equal(isDefaultInboxSort({ key: "date", dir: "asc" }), false);
  assert.equal(isDefaultInboxSort(null), false);
});

test("dates sort chronologically, not alphabetically", () => {
  const rows = [row("a", { postedAt: "2026-09-30" }), row("b", { postedAt: "2026-10-02" }), row("c", { postedAt: "2026-09-02" })];
  assert.deepEqual(ids(sortInboxRows(rows, pick, { key: "date", dir: "desc" })), ["b", "a", "c"]);
  assert.deepEqual(ids(sortInboxRows(rows, pick, { key: "date", dir: "asc" })), ["c", "a", "b"]);
});

test("scores sort numerically (9 < 10)", () => {
  const rows = [row("a", { score: 9 }), row("b", { score: 10 }), row("c", { score: 2.5 })];
  assert.deepEqual(ids(sortInboxRows(rows, pick, { key: "score", dir: "desc" })), ["b", "a", "c"]);
  assert.deepEqual(ids(sortInboxRows(rows, pick, { key: "score", dir: "asc" })), ["c", "a", "b"]);
});

test("missing values go last in both directions and are never treated as smallest", () => {
  const rows = [row("none"), row("a", { score: 1, company: "Acme", location: "Remote", postedAt: "2026-10-01" }), row("b", { score: 3, company: "Zed", location: "Berlin", postedAt: "2026-10-05" })];
  for (const key of ["score", "company", "location", "date"] as const) {
    assert.equal(sortInboxRows(rows, pick, { key, dir: "asc" }).at(-1)?.id, "none", `${key} asc`);
    assert.equal(sortInboxRows(rows, pick, { key, dir: "desc" }).at(-1)?.id, "none", `${key} desc`);
  }
});

test("text sort ignores case and is stable for ties", () => {
  const rows = [row("1", { company: "beta" }), row("2", { company: "Alpha" }), row("3", { company: "alpha" })];
  assert.deepEqual(ids(sortInboxRows(rows, pick, { key: "company", dir: "asc" })), ["2", "3", "1"]);
});

test("unsorted keeps the incoming order and does not mutate the input", () => {
  const rows = [row("x", { company: "Z" }), row("y", { company: "A" })];
  const out = sortInboxRows(rows, pick, null);
  assert.deepEqual(ids(out), ["x", "y"]);
  assert.notEqual(out, rows);
});

test("provider labels come from the API provider and never invent a source", () => {
  assert.equal(providerLabel("workday-full"), "Workday");
  assert.equal(providerLabel("oraclecloud-api"), "Oraclecloud");
  assert.equal(providerLabel("gmail:LinkedIn Job Alerts"), "LinkedIn Job Alerts");
  assert.equal(providerLabel("gmail:"), "Alert");
  assert.equal(providerLabel(undefined), "Unknown");
  assert.equal(providerLabel("  "), "Unknown");
});

import { identityConflictNote, postingRef } from "../../../web/src/lib/inbox-table.ts";

test("a posting is referenced by its persistent id, #<id>", () => {
  assert.equal(postingRef(7421), "#7421");
  assert.equal(postingRef(2961), "#2961");
});

test("the identity-conflict note names the counterpart by id and stays neutral", () => {
  assert.equal(identityConflictNote([{ postingId: 3424 }]), "Identity conflict with #3424");
  assert.equal(identityConflictNote([{ postingId: 2 }, { postingId: 9 }]), "Identity conflict with #2, #9");
  assert.equal(identityConflictNote([]), null);
  assert.equal(identityConflictNote(undefined), null);
  assert.doesNotMatch(identityConflictNote([{ postingId: 1 }])!, /duplicate|error|invalid|merge/i);
});

import { postingHref, seniorityBadge } from "../../../web/src/lib/inbox-table.ts";

test("a posting's internal page is /postings/<id>", () => {
  assert.equal(postingHref(2961), "/postings/2961");
});

test("seniority shows only for an explicit title marker, never for the 'mid' fallback guess", () => {
  assert.equal(seniorityBadge("Senior Systems Engineer"), "Senior");
  assert.equal(seniorityBadge("Staff Software Engineer"), "Staff+");
  assert.equal(seniorityBadge("Engineering Manager"), "Lead / Mgr");
  assert.equal(seniorityBadge("Software Engineer"), null);
  assert.equal(seniorityBadge("Account Executive"), null);
});
