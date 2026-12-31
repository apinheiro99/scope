// Run: node --test tests/lib/gmail-credential-renewal.test.ts
// Story #43 / Task #159: a renewed Gmail credential supersedes an EARLIER auth failure
// in Health and Dashboard (same idea as ADR-0039's desiredChangedAt), never a later one,
// and never hides the failed run (it stays as history in the occurrence/log).
import { test } from "node:test";
import assert from "node:assert/strict";
import { schedulerPillStatus, isAwaitingRunSinceRenewal, isFailureEvidenceFresh } from "../../../src/lib/operational/dashboard-status.ts";
import { buildHealthIssues, buildMonitoredSystems, DIAGNOSIS_LABELS } from "../../../src/lib/operational/health-issues.ts";
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

const FAILED_AT = "2026-10-08T23:50:00.000Z";
const BEFORE = "2026-10-08T23:00:00.000Z";
const AFTER = "2026-10-09T03:00:00.000Z";

function entry({ failureClass = "auth_invalid_grant", renewedAt = AFTER, status = "failed", startedAt = FAILED_AT, credential = true } = {}) {
  return {
    name: "gmail-intake",
    configured: { enabled: true, desiredChangedAt: "2026-10-08T21:56:09.173Z", pollIntervalMinutes: 10, activeWindowStart: "00:00", activeWindowEnd: "23:59" },
    occurrence: {
      evaluatedAt: AFTER,
      evidenceState: "ok",
      latest: { scheduledFor: startedAt, expectedBy: null, status, startedAt, finishedAt: "2026-10-08T23:50:06.419Z", durationMs: 6403, runId: "email-intake-20261008-235000-5bef", exitCode: 10, errorMessage: "invalid_grant: Bad Request", failureClass, logRef: null, updatedAt: startedAt },
    },
    ...(credential ? { credential: { updatedAt: renewedAt } } : {}),
  };
}
const ok = (e) => ({ state: "ok", data: { schedulers: [e] } });

test("a credential renewed after an auth failure supersedes it: unknown/waiting, not Critical", () => {
  const e = entry();
  assert.equal(isAwaitingRunSinceRenewal(e), true);
  assert.equal(isFailureEvidenceFresh(e), false, "the old failure is no longer fresh evidence of the current state");
  const pill = schedulerPillStatus(ok(e), "gmail-intake");
  assert.equal(pill.status, "unknown");
  assert.match(pill.detail, /renewed .*waiting for the next run/i);
});

test("Health says access was renewed, does not present renewal as the fix, and keeps the failed run as history", () => {
  const e = entry();
  const issue = buildHealthIssues(ok(e)).find((i) => i.id === "email-intake");
  assert.equal(issue.severity, "unknown");
  assert.equal(issue.diagnosis, DIAGNOSIS_LABELS.accessRenewed);
  assert.equal(issue.title, "Email access was renewed");
  assert.equal(issue.actions.some((a) => a.intent === "renew-email-access" && a.kind === "primary"), false, "renewal already done: it is not the fix");
  assert.equal(issue.runId, "email-intake-20261008-235000-5bef", "the failed run stays visible as history");
  assert.ok(issue.matchedEvidence.includes("failureClass: auth_invalid_grant"));
  const sys = buildMonitoredSystems(ok(e), null).find((s) => s.id === "email-intake");
  assert.notEqual(sys.severity, "error");
});

test("a failure that started AFTER the renewal is still current (Critical + renew offered)", () => {
  const e = entry({ renewedAt: BEFORE });
  assert.equal(isAwaitingRunSinceRenewal(e), false);
  assert.equal(schedulerPillStatus(ok(e), "gmail-intake").status, "error");
  const issue = buildHealthIssues(ok(e)).find((i) => i.id === "email-intake");
  assert.equal(issue.severity, "error");
  assert.ok(issue.actions.some((a) => a.intent === "renew-email-access"));
});

test("only failures that renewal fixes are superseded; network, provider and client problems stay current", () => {
  for (const failureClass of ["network", "network_dns", "timeout", "provider_unavailable", "local_dependency", "auth_invalid_client", "internal_error", "unknown"]) {
    assert.equal(isAwaitingRunSinceRenewal(entry({ failureClass })), false, failureClass);
  }
  for (const failureClass of ["auth_invalid_grant", "auth_missing_credentials", "auth_malformed_credentials", "auth_other"]) {
    assert.equal(isAwaitingRunSinceRenewal(entry({ failureClass })), true, failureClass);
  }
});

test("no credential metadata, a successful run, or an unparseable date never supersede anything", () => {
  assert.equal(isAwaitingRunSinceRenewal(entry({ credential: false })), false);
  assert.equal(isAwaitingRunSinceRenewal({ ...entry(), credential: { updatedAt: null } }), false);
  assert.equal(isAwaitingRunSinceRenewal(entry({ status: "succeeded" })), false);
  assert.equal(isAwaitingRunSinceRenewal(entry({ renewedAt: "not a date" })), false);
});

test("a read-only access is an action required while reading keeps working; a wider or renewed one is not", () => {
  const healthy = (credential, filing = null) => ({ ...entry(), occurrence: { ...entry().occurrence, latest: { ...entry().occurrence.latest, status: "completed", failureClass: null, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() } }, credential, filing });
  const issueOf = (e) => buildHealthIssues(ok(e)).find((i) => i.id === "email-intake");
  const updatedAt = BEFORE;
  const issue = issueOf(healthy({ updatedAt, permission: "read" }));
  assert.equal(issue.title, "Authorize again to let SCOPE file e-mails");
  assert.equal(issue.severity, "attention");
  assert.ok(issue.actions.some((a) => a.intent === "renew-email-access" && a.kind === "primary"));
  assert.equal(issueOf(healthy({ updatedAt, permission: "organize" })), undefined);
  assert.equal(issueOf(healthy({ updatedAt: new Date().toISOString(), permission: "organize" }, { state: "consent_needed", at: BEFORE })), undefined);
});

test("authorizing Gmail is reachable for every failure class, as the fix only when it is one", () => {
  for (const failureClass of ["local_dependency", "network", "auth_invalid_client", "internal_error"]) {
    const action = buildHealthIssues(ok(entry({ renewedAt: BEFORE, failureClass }))).find((i) => i.id === "email-intake").actions.find((a) => a.intent === "renew-email-access");
    assert.equal(action?.kind, "diagnostic", failureClass);
  }
});
