// Taiga Issue #389: one behavior per entity. A row opens the posting inside SCOPE; leaving SCOPE is the explicit action.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../web/src");
const table = readFileSync(join(root, "components/inbox/inbox-table.tsx"), "utf8");
const page = readFileSync(join(root, "app/postings/[id]/page.tsx"), "utf8");
const today = readFileSync(join(root, "components/home/decision-card.tsx"), "utf8");

test("a Pipeline row opens the internal posting page", () => {
  assert.match(table, /onClick=\{\(e\) => openDetail\(e, job\.id\)\}/);
  assert.match(table, /router\.push\(postingHref\(id\)\)/);
  // The whole row is the target (PO, Story #495): the role is plain text, not a second link to the same page.
  assert.doesNotMatch(table, /<Link href=\{postingHref\(job\.id\)\}[^>]*>\s*\{job\.role\}/);
  assert.match(table, /className=\{pipelineRowClass\(isSelected\)\}/);
});

test("the Rate Limit views open the posting from the row too, with the same row treatment", () => {
  const rl = readFileSync(join(root, "components/pipeline/retrieval-queue-table.tsx"), "utf8");
  assert.match(rl, /onClick=\{\(e\) => openDetail\(e, i\.postingId\)\}/);
  assert.match(rl, /router\.push\(postingHref\(id\)\)/);
  assert.match(rl, /className=\{pipelineRowClass\(selected\.has\(i\.postingId\)\)\}/);
  assert.doesNotMatch(rl, /<Link/);
});

test("clicks on real controls do not trigger the row navigation", () => {
  const lib = readFileSync(join(root, "lib/inbox-table.ts"), "utf8");
  assert.match(lib, /closest\?\.\("a, button, input, label, select"\)/);
  assert.match(table, /isRowControl\(e\.target\)/);
});

test("only the explicit 'Open the posting' action leaves SCOPE", () => {
  const external = [...table.matchAll(/<a\s[^>]*href=\{job\.url\}/g)];
  assert.equal(external.length, 1, "exactly one external anchor in the row");
  assert.match(table, /<a\s[^>]*href=\{job\.url\}[^>]*target="_blank"[^>]*title="Open the posting"/s);
  assert.doesNotMatch(table.replace(/<a\s[^>]*href=\{job\.url\}[\s\S]*?<\/a>/, ""), /href=\{job\.url\}/);
});

test("the identity-conflict link opens the counterpart's internal page, never the external posting", () => {
  assert.match(table, /<Link href=\{postingHref\(c\.postingId\)\}[^>]*>\{postingRef\(c\.postingId\)\}/);
  assert.doesNotMatch(table, /#posting-\$\{c\.postingId\}/);
  assert.match(page, /<Link href=\{postingHref\(c\.postingId\)\}/);
});

test("the posting page keeps the external link explicit and links an application only from the API's list", () => {
  // Explicit external-link contract: a new tab with noopener, the plain "Open the posting" action, and a tracking link labelled as such.
  assert.match(page, /target="_blank" rel="noopener noreferrer"/);
  assert.match(page, /"Open the posting"/);
  assert.match(page, /urlKind === "tracking"[\s\S]*Open the source link/);
  assert.match(page, /p\.applications\.length > 0/);
});

test("Today -> Review still opens the application report", () => {
  assert.match(today, /href=\{`\/pipeline\/\$\{app\.n\}`\}/);
});
