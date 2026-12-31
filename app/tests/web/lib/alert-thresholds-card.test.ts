// Taiga SCOPE Task #737: the alert thresholds settings. The draft <-> PATCH mapping is pure and tested directly; the card source is checked
// for the rules that must not drift (shared 500 ms autosave, no Save button, no localStorage, a disabled threshold is never shown as healthy).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { incomplete, toDraft, toPatch, type DirtyKey } from "../../../web/src/lib/alert-thresholds-draft.ts";

const WEB = new URL("../../../web/", import.meta.url);
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const card = strip(readFileSync(new URL("src/components/observability/onboarding/alert-settings.tsx", WEB), "utf8"));
const defaults = { executionStarvationMinutes: 10, coverageGapIntervals: 2, queueDepthWarning: null, lowSlotUtilization: null, successRatioWarning: null };
const dirty = (...k: DirtyKey[]) => new Set<DirtyKey>(k);

test("a draft built from the server's defaults shows every nullable threshold as disabled, not as zero", () => {
  const d = toDraft(defaults);
  assert.deepEqual([d.queueOn, d.lowOn, d.succOn], [false, false, false]);
  assert.deepEqual([d.queue, d.lowPct, d.lowMin, d.succ], ["", "", "", ""]);
});

test("only the edited fields are sent, so the starvation default (2 x interval) is not pinned by an unrelated edit", () => {
  const d = toDraft(defaults);
  assert.deepEqual(toPatch({ ...d, gap: "4" }, dirty("gap")), { coverageGapIntervals: 4 });
  assert.deepEqual(toPatch({ ...d, starvation: "30" }, dirty("starvation")), { executionStarvationMinutes: 30 });
});

test("disabling sends null (never zero); enabling sends the typed numbers; a pair is sent together", () => {
  const on = { ...toDraft(defaults), queueOn: true, queue: "50", lowOn: true, lowPct: "30", lowMin: "15", succOn: true, succ: "90" };
  assert.deepEqual(toPatch(on, dirty("queue", "low", "succ")), { queueDepthWarning: 50, lowSlotUtilization: { thresholdPercent: 30, durationMinutes: 15 }, successRatioWarning: 90 });
  const off = { ...on, queueOn: false, lowOn: false, succOn: false };
  assert.deepEqual(toPatch(off, dirty("queue", "low", "succ")), { queueDepthWarning: null, lowSlotUtilization: null, successRatioWarning: null });
});

test("typed values are sent as typed: blank/decimal/non-numeric are for the server to reject, nothing is silently defaulted", () => {
  const d = toDraft(defaults);
  assert.equal(toPatch({ ...d, gap: "2.5" }, dirty("gap")).coverageGapIntervals, 2.5);
  assert.ok(Number.isNaN(toPatch({ ...d, gap: "abc" }, dirty("gap")).coverageGapIntervals as number));
  assert.equal(toPatch({ ...d, starvation: "" }, dirty("starvation")).executionStarvationMinutes, 0);
});

test("an enabled threshold with an empty field is held back while the user is still typing it", () => {
  const d = toDraft(defaults);
  assert.equal(incomplete({ ...d, queueOn: true, queue: "" }, dirty("queue")), true);
  assert.equal(incomplete({ ...d, lowOn: true, lowPct: "30", lowMin: "" }, dirty("low")), true);
  assert.equal(incomplete({ ...d, queueOn: true, queue: "5" }, dirty("queue")), false);
  assert.equal(incomplete({ ...d, queueOn: false }, dirty("queue")), false, "disabling is complete (null)");
  assert.equal(incomplete({ ...d, queueOn: true, queue: "" }, dirty("gap")), false, "only the edited thresholds are checked");
});

test("card source contract: shared autosave, server settings, no Save button, no localStorage, Disabled is visible, no client alert calculation", () => {
  assert.match(card, /useAutosave/);
  assert.match(card, /fetchSystemSettings\(\)/);
  assert.match(card, /saveOnboardingObservability\(\{ alerts: patch \}\)/);
  assert.doesNotMatch(card, /localStorage|sessionStorage/);
  assert.doesNotMatch(card, /<button/i);
  for (const t of ["Disabled", "Loading…", "not evaluated yet"]) assert.ok(card.includes(t), `text ${t}`);
  assert.doesNotMatch(card, /"firing"|"resolved"|alertState|evaluateAlert|slotUtilization\(/, "the card never derives alert state (the backend evaluator is the only calculator)");
});
