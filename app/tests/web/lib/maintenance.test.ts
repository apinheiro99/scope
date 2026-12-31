// Run: node --test tests/lib/maintenance.test.ts
//
// Taiga SCOPE Story #287: the wording the Config backup section derives from
// backend state. Labels follow the plan's stage names; percentages exist only
// with a real denominator; a damaged backup is never shown as verified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBytes, isActive, phaseLabel, progressText, verificationLabel, workerStateLabel } from "../../../web/src/lib/maintenance.ts";

test("stage labels use the plan's names and call the first restore step a rescue backup", () => {
  assert.equal(phaseLabel({ kind: "backup", phase: "blocking-new-work" }), "Blocking new work");
  assert.equal(phaseLabel({ kind: "backup", phase: "waiting-for-workers" }), "Waiting for workers");
  assert.equal(phaseLabel({ kind: "backup", phase: "creating-backup" }), "Creating backup");
  assert.equal(phaseLabel({ kind: "restore", phase: "creating-backup" }), "Creating rescue backup");
  assert.equal(phaseLabel({ kind: "restore", phase: "replacing-database" }), "Replacing database");
  assert.equal(phaseLabel({ kind: "backup", phase: "resuming" }), "Resuming");
  assert.equal(phaseLabel({ kind: "backup", phase: "completed" }), "Completed");
  assert.equal(phaseLabel({ kind: "restore", phase: "failed" }), "Failed");
});

test("only non-terminal phases are active", () => {
  const op = (phase: string) => ({ phase }) as never;
  assert.equal(isActive(null), false);
  assert.equal(isActive(op("waiting-for-workers")), true);
  assert.equal(isActive(op("completed")), false);
  assert.equal(isActive(op("failed")), false);
});

test("progress text exists only with a real denominator", () => {
  assert.equal(progressText(null), null);
  assert.equal(progressText({ done: 3, total: 0, unit: "tables" }), null);
  assert.equal(progressText({ done: 12, total: 33, unit: "tables" }), "12 / 33 tables");
});

test("a damaged or unverifiable backup is never labelled verified", () => {
  assert.equal(verificationLabel({ verification: "ok", valid: true }), "Verified");
  for (const v of ["no-manifest", "unreadable-manifest", "missing-artifact", "size-mismatch", "hash-mismatch"] as const) {
    assert.match(verificationLabel({ verification: v, valid: false }), /^Not usable/);
  }
  assert.notEqual(verificationLabel({ verification: "ok", valid: false }), "Verified");
});

test("worker states say that disabled workers stay disabled", () => {
  assert.equal(workerStateLabel({ job: "scan", label: "x", enabled: false, state: "disabled" }), "Disabled (stays disabled)");
  assert.equal(workerStateLabel({ job: "scan", label: "x", enabled: true, state: "running" }), "Still running");
});

test("byte sizes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(26_804_224), "25.6 MB");
});
