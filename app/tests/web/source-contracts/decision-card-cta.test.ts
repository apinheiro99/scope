import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../../web/src/components/home/decision-card.tsx"),
  "utf8",
);

test("Today primary action opens the report, not Mark applied", () => {
  const primary = src.indexOf('href={`/pipeline/${app.n}`}');
  const markButton = src.indexOf('onClick={markApplied}');
  assert.notEqual(primary, -1);
  assert.notEqual(markButton, -1);
  assert.ok(primary < markButton, "report link must render before the Mark applied button");
  assert.match(src, /> Review\s*</);
});

test("the Applied write is gated behind a confirmation, never fired on a bare click", () => {
  // #317: the button used to call setStatus("Applied") directly from onClick,
  // writing a real terminal status with no confirmation. It must now go
  // through markApplied(), which calls confirmMarkApplied() and returns early
  // (never reaching setStatus) when the user cancels.
  assert.doesNotMatch(src, /onClick=\{\(\)\s*=>\s*setStatus\("Applied"\)\}/, "Applied must not be wired to a bare setStatus call");
  assert.match(src, /confirmMarkApplied\(/);
  const gate = src.indexOf("confirmMarkApplied(");
  const write = src.indexOf('setStatus("Applied")');
  assert.notEqual(gate, -1);
  assert.notEqual(write, -1);
  assert.ok(gate < write, "the confirmation check must come before the status write");
  assert.match(src, /if\s*\(!confirmMarkApplied\([^)]*\)\)\s*return;/, "cancelling the confirm must return before writing");
});

test("the button label is an explicit action, not a passive status word", () => {
  assert.match(src, /Mark applied/);
  assert.doesNotMatch(src, />\s*Applied\s*</, "bare \"Applied\" reads as a status indicator, not an action");
});
