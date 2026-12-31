// Taiga SCOPE Story #495 / Tasks #500 and #501: the Pipeline operational views of the retrieval retry queue and the
// label/counter separation of its tabs. Source-level contract (the rendered check runs against the real page at the gate):
//  - the four views exist, in the approved names, and there is no "verified" view;
//  - counters come from the API summary, never from the client;
//  - every tab button is `inline-flex` WITH a gap, because an inline-flex container drops the whitespace between the label
//    and the counter and rendered "INBOX4881";
//  - Delete asks for a confirmation that names the count, and the API call carries it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "web", "src");
const view = readFileSync(join(WEB, "components", "pipeline-view.tsx"), "utf8");
const table = readFileSync(join(WEB, "components", "pipeline", "retrieval-queue-table.tsx"), "utf8");
const lib = readFileSync(join(WEB, "lib", "maintenance.ts"), "utf8");

test("the four operational views exist and there is no verified view", () => {
  for (const name of ["RATE LIMIT", "UNVERIFIABLE", "MISMATCH", "EXPIRED"]) assert.match(view, new RegExp(`tab: "${name}"`));
  assert.doesNotMatch(view, /tab: "VERIFIED"/i);
  assert.doesNotMatch(view, /RATE LIMITED/, "the approved tab name is RATE LIMIT");
  assert.doesNotMatch(table, /VERIFIED tab|view === "verified"/i);
});

test("tab counters come from the API summary, not from client-side counting of queue rows", () => {
  assert.match(view, /useScreenSnapshot<PipelineScreenView>\(\)/);
  assert.doesNotMatch(view, /fetchRetrievalSummary|subscribeLive/);
  assert.match(view, /retrieval\.counters\[view\]/);
  assert.doesNotMatch(view, /items\.filter|\.items\.length/);
});

test("every tab button separates its label from its counter", () => {
  const buttons = [...view.matchAll(/className=\{cn\(\s*"([^"]*inline-flex[^"]*)"/g)].map((m) => m[1]);
  assert.ok(buttons.length >= 2, "both tab maps (tracker tabs and retrieval tabs) are present");
  // Label over count (flex-col), one line and no truncation: a long label such as UNVERIFIABLE must never show an ellipsis.
  for (const cls of buttons) {
    assert.match(cls, /\bgap-\d/, `an inline-flex tab drops the label/counter whitespace: ${cls}`);
    assert.match(cls, /\bflex-col\b/, `label and counter are stacked: ${cls}`);
    assert.match(cls, /whitespace-nowrap/, `a label is never wrapped or cut: ${cls}`);
    assert.doesNotMatch(cls, /truncate|text-ellipsis/, `no ellipsis: ${cls}`);
  }
});

test("retrieval views hold no business rule: actions go to the API and Delete names the count", () => {
  assert.match(lib, /confirmCount: postingIds\.length/);
  assert.match(table, /Delete \{confirm\.length\} posting/);
  assert.match(table, /retryRetrievalNow\(ids\)/);
  assert.match(table, /i\.deletable|deleteRetrievalPostings/);
  assert.doesNotMatch(table, /status === "expired" &&.*delete|PROVEN|proven_expiry/i);
});
