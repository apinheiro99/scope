// Run: node --test tests/lib/status-canon.test.ts
// Canonical scheduler status vocabulary (Taiga Story #107): one presentation
// source for Config, Health, Dashboard and the detail modal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { presentationFor, toCanonical, worstSeverity } from "../../../web/src/lib/status-canon.ts";

test("Disabled (idle) is never presented as Healthy", () => {
  const disabled = presentationFor("idle");
  const healthy = presentationFor("ok");
  assert.equal(disabled.key, "disabled");
  assert.equal(disabled.label, "Disabled");
  assert.notEqual(disabled.label, healthy.label);
  assert.notEqual(disabled.classes, healthy.classes);
  assert.notEqual(disabled.dot, healthy.dot);
});

test("raw statuses normalize to the canonical labels (error -> Critical, never 'Error')", () => {
  assert.equal(presentationFor("error").label, "Critical");
  assert.equal(presentationFor("attention").label, "Attention");
  assert.equal(presentationFor("ok").label, "Healthy");
  assert.equal(presentationFor("unknown").label, "Unknown");
  const labels = (["ok", "attention", "error", "unknown", "idle"] as const).map((s) => presentationFor(s).label);
  assert.ok(!labels.includes("Error") && !labels.includes("OK"));
});

test("Disabled does not raise the worst-severity roll-up", () => {
  assert.equal(worstSeverity([toCanonical("idle"), toCanonical("idle")]), "healthy");
  assert.equal(worstSeverity([toCanonical("idle"), toCanonical("error")]), "critical");
});

// Guard against re-introducing a local status map in the surfaces that used to have one.
test("Observability and Health render status through the shared presentation, with no local label map", () => {
  const workers = readFileSync(new URL("../../../web/src/components/observability/observability-view.tsx", import.meta.url), "utf8");
  const health = readFileSync(new URL("../../../web/src/components/health/health-page.tsx", import.meta.url), "utf8");
  assert.ok(workers.includes("StatusPill"));
  assert.ok(!/TONE_CLASSES|error:\s*"Error"/.test(workers));
  assert.ok(health.includes("presentationFor"));
  assert.ok(!/SEVERITY_STYLE/.test(health));
  // Health observes only: the Action/Open column is gone and On/off lives in Observability.
  assert.ok(!/>Action</.test(health));
  assert.ok(!/patchScheduler/.test(health));
  assert.ok(/<Switch\b/.test(workers));
});
