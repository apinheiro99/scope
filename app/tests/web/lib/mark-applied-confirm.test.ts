// Regression for the Today "Mark applied" confirmation gate (#317).
//
// The Today card's "Applied" button used to write a real, terminal status
// (POST /api/status) on a single bare click, visually indistinguishable from
// Review/Skip — see /scope/temp/scope_today_screen_audit_for_gpt.md. The fix
// (decision-card.tsx's markApplied()) refuses to call setStatus("Applied")
// unless confirmMarkApplied() returns true.
//
// This test exercises confirmMarkApplied directly with a stubbed confirmFn —
// no DOM/React renderer is available under `node --test` (no TS runner, no
// jsdom in this project; see status-alias.test.mjs), so the pure gate is the
// unit under test. decision-card.tsx wires confirmFn to window.confirm and
// gates setStatus on the return value; that wiring is covered by the
// companion source-shape assertions in decision-card-cta.test.mjs.
//
// Run:  node --test tests/lib/mark-applied-confirm.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmMarkApplied, markAppliedMessage } from "../../../web/src/lib/mark-applied.mjs";

test("cancelling the confirm returns false and never calls the writer", () => {
  let writerCalled = false;
  const cancelledConfirm = () => false; // user clicked Cancel
  const ok = confirmMarkApplied("DRW", "Senior Software Engineer", cancelledConfirm);
  if (ok) writerCalled = true;
  assert.equal(ok, false);
  assert.equal(writerCalled, false, "POST /api/status must not fire when the user cancels");
});

test("accepting the confirm returns true, so the writer fires", () => {
  let writerCalled = false;
  const acceptedConfirm = () => true; // user clicked OK
  const ok = confirmMarkApplied("Two Sigma", "Quantitative Software Engineer: Fast Engineering", acceptedConfirm);
  if (ok) writerCalled = true;
  assert.equal(ok, true);
  assert.equal(writerCalled, true, "POST /api/status must fire once the user confirms");
});

test("confirm message names the company and role and states this is a real write", () => {
  const msg = markAppliedMessage("NVIDIA", "Senior HPC Performance Engineer");
  assert.match(msg, /NVIDIA/);
  assert.match(msg, /Senior HPC Performance Engineer/);
  assert.match(msg, /real status change/i);
});

test("confirmFn receives the exact message the user will see", () => {
  const seen = [];
  confirmMarkApplied("Citadel Securities", "C++ Software Engineer", (msg) => {
    seen.push(msg);
    return true;
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], markAppliedMessage("Citadel Securities", "C++ Software Engineer"));
});
