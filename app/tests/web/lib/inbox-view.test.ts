import { test } from "node:test";
import assert from "node:assert/strict";
import { viewInbox, type InboxQuery } from "../../../web/src/lib/inbox-view.ts";

const job = (id: number, company: string, extra: object = {}) => ({ id, identityConflicts: [], url: `https://jobs.lever.co/x/${id}`, company, role: "Senior Engineer", done: false, postedAt: "2026-01-01", ...extra });
const query: InboxQuery = { within: null, sources: [], seniorities: [], location: "", keyword: "", minMatch: null, sort: { key: "company", dir: "asc" }, hidden: [], limit: 2 };
const inbox = [job(1, "Charlie"), job(2, "Alpha"), job(3, "Bravo"), job(4, "Done", { done: true })];

test("sorts and counts over every pending posting, returning one page", () => {
  const v = viewInbox(inbox, query, 0);
  assert.deepEqual(v.rows.map((r) => r.company), ["Alpha", "Bravo"]);
  assert.equal(v.matches, 3);
  assert.equal(v.total, 3);
});

test("search reaches postings beyond the page; hidden ones are excluded", () => {
  assert.equal(viewInbox(inbox, { ...query, keyword: "charl", limit: 1 }, 0).rows[0].id, 1);
  assert.equal(viewInbox(inbox, { ...query, hidden: [inbox[0].url] }, 0).total, 2);
});

test("a minimum match keeps only postings with a known percentage at or above it", () => {
  const fit = (matchPercent: number | null) => ({ fit: { matchPercent, rankScore: matchPercent, noScoreReason: null, scoredAt: null, stale: false } });
  const matched = [job(1, "Alpha", fit(80)), job(2, "Bravo", fit(60)), job(3, "Charlie", fit(null)), job(4, "Delta")];
  assert.deepEqual(viewInbox(matched, { ...query, minMatch: 70 }, 0).rows.map((r) => r.id), [1]);
});
