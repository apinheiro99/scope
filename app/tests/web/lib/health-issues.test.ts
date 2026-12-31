// Run: node --test tests/lib/health-issues.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHealthIssues, buildMonitoredSystems, countBySeverity, overallHealthState, badgeCount, healthUnits, systemsOverview, diagnoseFromEvidence, DIAGNOSIS_LABELS } from "../../../src/lib/operational/health-issues.ts";
import { humanizeTimestamp } from "../../../src/lib/operational/format-time.ts";
import { ranAt } from "../../support/scheduler-occurrence.ts";

function schedulersResult(entries) {
  return { state: "ok", data: { schedulers: entries } };
}

// Task #517 (ADR-0029, corrected round): a trusted current failure now
// requires real occurrence evidence — occurrence.evidenceState "ok" with a
// terminal status (completed/failed/running) — never a fresh
// a fresh timestamp alone. Tests that need the "trusted failure" branch attach
// this; tests proving the no-evidence degradation deliberately omit it.
// scheduler_occurrences.status has only these three values (Task #31) — there
// is no scheduling-only status any more, so there is no such degradation case.
function trustedFailureOccurrence(status = "failed", failureClass = null, errorMessage = null) {
  return {
    evaluatedAt: new Date().toISOString(),
    evidenceState: "ok",
    latest: { scheduledFor: new Date().toISOString(), expectedBy: null, status, startedAt: null, finishedAt: new Date().toISOString(), durationMs: 500, runId: "occ-test", exitCode: 1, errorMessage, failureClass, logRef: null, updatedAt: new Date().toISOString() },
  };
}

// A run in progress, as the API reports it: latest.status === "running" with ok
// evidence (Taiga #400/#401). There is no separate runState slot any more.
function runningOccurrence(runId: string, startedAt: string) {
  const occ = trustedFailureOccurrence("running");
  return { ...occ, latest: { ...occ.latest, runId, startedAt, finishedAt: null, exitCode: null } };
}

test("Email auth failure is detected and produces the auth-specific issue", () => {
  const result = schedulersResult([
    {
      name: "gmail-intake",
      configured: { enabled: true, pollIntervalMinutes: 5 },
      occurrence: trustedFailureOccurrence("failed", "auth_invalid_grant", "invalid_grant: Token has been expired or revoked."),
    },
  ]);
  const issues = buildHealthIssues(result);
  const email = issues.find((i) => i.id === "email-intake");
  assert.ok(email, "expected an email-intake issue");
  assert.equal(email.severity, "error");
  assert.equal(email.source, "Email intake");
  assert.equal(email.provider, "Gmail");
  assert.equal(email.title, "Email intake authentication failed");
  assert.equal(email.diagnosis, DIAGNOSIS_LABELS.emailAuth);
  assert.ok(email.matchedEvidence.includes("failureClass: auth_invalid_grant"));
  assert.match(email.impact, /Email replies are not entering the pipeline/);
  const primary = email.actions.find((a) => a.kind === "primary");
  assert.equal(primary.label, "Renew email access");
  assert.equal(primary.intent, "renew-email-access", "renewal starts the web OAuth flow (Story #43)");
  assert.notEqual(primary.disabled, true, "the renewal action is wired: it must not be disabled");
  assert.equal(primary.href, undefined, "it runs the flow in the page, it does not navigate to a fixed href");
});

// --- Task #517 (ADR-0029): Health freshness/trust rule ---------------------
// Corrected round: the primary (and only) source is the real occurrence
// contract (occurrence.evidenceState + occurrence.latest.status) from Task
// #516/REP-0040 — a fresh timestamp is never sufficient
// on its own (that was the insufficient proxy from the prior round).



test("a failed run WITH real occurrence evidence (terminal status) still produces the trusted logical diagnosis", () => {
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: trustedFailureOccurrence("failed", "auth_invalid_grant", "invalid_grant") },
  ]);
  const issues = buildHealthIssues(result);
  const email = issues.find((i) => i.id === "email-intake");
  assert.equal(email.severity, "error");
  assert.equal(email.diagnosis, DIAGNOSIS_LABELS.emailAuth);
});


test("Health and Dashboard derive severity from the same occurrence-based rule (isFailureEvidenceFresh via schedulerPillStatus) — no parallel/local status logic", () => {
  const trusted = schedulersResult([{ name: "discovery", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: trustedFailureOccurrence("failed", null, "run FAILED: network unreachable") }]);
  const trustedIssue = buildHealthIssues(trusted).find((i) => i.id === "discovery");
  assert.equal(trustedIssue.severity, "attention", "discovery's failure severity is 'attention', not 'error' (only gmail-intake is Critical) — but it must still escalate once occurrence evidence trusts it");
});

test("Email intake failure with unrecognized log text is not identified, never a guess", () => {
  const result = schedulersResult([
    {
      name: "gmail-intake",
      configured: { enabled: true, pollIntervalMinutes: 5 },
      occurrence: trustedFailureOccurrence(),
    },
  ]);
  const issues = buildHealthIssues(result);
  const email = issues.find((i) => i.id === "email-intake");
  assert.equal(email.title, "Email intake failed");
  assert.equal(email.diagnosis, DIAGNOSIS_LABELS.notIdentified);
  assert.deepEqual(email.matchedEvidence, ["None"]);
  assert.ok(email.diagnosisExplanation);
});

test("every issue carries impact, evidence, and at least one action — no bare issue", () => {
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 } },
    { name: "rank", configured: { enabled: true, pollIntervalMinutes: 60 }, occurrence: ranAt(new Date(Date.now() - 500 * 60_000).toISOString()) },
  ]);
  const issues = buildHealthIssues(result);
  assert.ok(issues.length > 0);
  for (const issue of issues) {
    assert.ok(issue.impact.length > 0);
    assert.ok(issue.evidence.length > 0);
    assert.ok(issue.actions.length > 0);
  }
});

test("empty state: all schedulers healthy produces zero issues and a clear overall state", () => {
  const now = new Date().toISOString();
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
    { name: "scan", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
    { name: "rank", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
    { name: "discovery", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
  ]);
  const issues = buildHealthIssues(result);
  assert.equal(issues.length, 0);
  assert.equal(overallHealthState(countBySeverity(issues)), "clear");
  assert.equal(badgeCount(countBySeverity(issues)), null);
});

test("badge count: red wins on any error even alongside attention issues", () => {
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: trustedFailureOccurrence("failed", "auth_other", "unauthorized_client") },
    { name: "rank", configured: { enabled: true, pollIntervalMinutes: 60 }, occurrence: ranAt(new Date(Date.now() - 500 * 60_000).toISOString()) },
  ]);
  const issues = buildHealthIssues(result);
  const badge = badgeCount(countBySeverity(issues));
  assert.equal(badge.color, "red");
  assert.ok(badge.count >= 1);
});

test("null schedulers (loading) never throws and yields no issues", () => {
  assert.deepEqual(buildHealthIssues(null), []);
});

test("unreachable observability API produces a single unknown/error issue, not a blank screen", () => {
  const issues = buildHealthIssues({ state: "unreachable", reason: "timed out after 8s" });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].id, "observability-api");
  assert.equal(issues[0].severity, "unknown");
});

// Taiga #520: overallHealthState is the single source both Dashboard's
// systemHeadline() and Health's hero read — Critical > Attention > Unknown
// > Healthy, with Unknown never folded into "attention" or silently "clear".
test("overallHealthState severity precedence: critical > attention > unknown > healthy", () => {
  assert.equal(overallHealthState({ critical: 1, attention: 1, unknown: 1, healthy: 0, disabled: 0 }), "issues");
  assert.equal(overallHealthState({ critical: 0, attention: 1, unknown: 1, healthy: 0, disabled: 0 }), "attention");
  assert.equal(overallHealthState({ critical: 0, attention: 0, unknown: 1, healthy: 3, disabled: 0 }), "unknown");
  assert.equal(overallHealthState({ critical: 0, attention: 0, unknown: 0, healthy: 4, disabled: 0 }), "clear");
});

// Taiga #520 (reported by the user): while schedulers is still loading
// (null), buildHealthIssues() returns [] (issues-only, no "healthy" rows,
// and empty when there's nothing to report yet) so counting the hero from
// issues alone silently reads as "clear"/green — while buildMonitoredSystems
// (always all 5 systems) already marks every one of them Unknown. The hero
// must be counted from the same comprehensive systems list the per-system
// cards use, not from the issues-only list.
test("health hero during loading: counting from systems (not issues) reports unknown, not clear", () => {
  const systems = buildMonitoredSystems(null, null);
  assert.ok(systems.length > 0);
  assert.ok(systems.every((s) => s.severity === "unknown"));

  const countsFromIssues = countBySeverity(buildHealthIssues(null));
  assert.deepEqual(countsFromIssues, { critical: 0, attention: 0, unknown: 0, healthy: 0, disabled: 0 });
  assert.equal(overallHealthState(countsFromIssues), "clear", "issues-only counting is the bug — documented here, not the fix");

  const countsFromSystems = countBySeverity(systems);
  assert.equal(countsFromSystems.unknown, systems.length);
  assert.equal(overallHealthState(countsFromSystems), "unknown");
});

test("buildMonitoredSystems always returns all 5 systems, healthy ones included", () => {
  const now = new Date().toISOString();
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
    { name: "discovery", configured: { enabled: true, pollIntervalMinutes: 1440 }, occurrence: ranAt(now) },
    { name: "rank", configured: { enabled: true, pollIntervalMinutes: 60 }, occurrence: ranAt(now) },
    { name: "scan", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
  ]);
  const systems = buildMonitoredSystems(result, { state: "ok", data: { total: 3, lastRunAt: now } });
  assert.equal(systems.length, 5);
  assert.deepEqual(
    systems.map((s) => s.id).sort(),
    ["database", "discovery", "email-intake", "rank", "scan"],
  );
  assert.ok(systems.every((s) => s.severity === "ok"));
  assert.ok(systems.every((s) => s.issue === null));
  const email = systems.find((s) => s.id === "email-intake");
  assert.equal(email.name, "Email intake");
  assert.equal(email.provider, "Gmail");
});

test("buildMonitoredSystems surfaces the failing system's issue while others stay healthy", () => {
  const now = new Date().toISOString();
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: trustedFailureOccurrence("failed", "auth_invalid_grant", "invalid_grant") },
    { name: "discovery", configured: { enabled: true, pollIntervalMinutes: 1440 }, occurrence: ranAt(now) },
    { name: "rank", configured: { enabled: true, pollIntervalMinutes: 60 }, occurrence: ranAt(now) },
    { name: "scan", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
  ]);
  const systems = buildMonitoredSystems(result, null);
  const email = systems.find((s) => s.id === "email-intake");
  assert.equal(email.severity, "error");
  assert.ok(email.issue);
  assert.equal(email.issue.diagnosis, DIAGNOSIS_LABELS.emailAuth);
  const discovery = systems.find((s) => s.id === "discovery");
  assert.equal(discovery.severity, "ok");
  assert.equal(discovery.issue, null);
});

test("a real active run is reported as running on the system without a fabricated prior failure, and on the healthy system too", () => {
  const now = new Date().toISOString();
  const started = new Date(Date.now() - 5_000).toISOString();
  const result = schedulersResult([
    {
      name: "gmail-intake",
      configured: { enabled: true, pollIntervalMinutes: 5 },
      occurrence: runningOccurrence("r-123", started),
    },
    { name: "discovery", configured: { enabled: true, pollIntervalMinutes: 1440 }, occurrence: ranAt(now) },
    {
      name: "rank",
      configured: { enabled: true, pollIntervalMinutes: 60 },
      occurrence: runningOccurrence("r-999", started),
    },
    { name: "scan", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: ranAt(now) },
  ]);
  const systems = buildMonitoredSystems(result, null);

  const email = systems.find((s) => s.id === "email-intake");
  // Current contract (no separate runState slot): the API reports only the latest occurrence, so a running run carries no prior-failure
  // evidence. Severity stays ok and nothing claims a previous failure; the 'Running now; previous run failed' evidence needs a failure issue.
  assert.equal(email.severity, "ok", "a running occurrence alone has no failure evidence");
  assert.ok(email.running, "email intake must report a real running signal");
  assert.equal(email.running.runId, "r-123");
  assert.doesNotMatch(email.evidence, /previous run failed/);

  // rank stays healthy (no issue) even while running — running is an
  // orthogonal signal to severity, never a fabricated "attention"/"error".
  // This case exercises the generic per-entry running logic itself.
  const rank = systems.find((s) => s.id === "rank");
  assert.equal(rank.severity, "ok");
  assert.ok(rank.running);
  assert.equal(rank.running.runId, "r-999");
});

test("diagnosis is independent of severity — an unidentified cause never counts as unknown status", () => {
  const result = schedulersResult([{ name: "scan", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: trustedFailureOccurrence("failed") }]);
  const issues = buildHealthIssues(result);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, "attention");
  assert.equal(issues[0].diagnosis, DIAGNOSIS_LABELS.notIdentified);
  const counts = countBySeverity(issues);
  assert.equal(counts.unknown, 0, "an unidentified-cause attention issue must not be counted as unknown severity");
});

test("generic failure pattern detection classifies a clear match, not a guess", () => {
  const result = schedulersResult([{ name: "rank", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence: trustedFailureOccurrence("failed", null, "run FAILED: deadlock detected") }]);
  const issues = buildHealthIssues(result);
  assert.equal(issues[0].diagnosis, DIAGNOSIS_LABELS.databaseLock);
  assert.ok(issues[0].matchedEvidence.some((m) => /deadlock/i.test(m)));
});

test("diagnoseFromEvidence: network timeout pattern", () => {
  const d = diagnoseFromEvidence("fetch failed: ETIMEDOUT after 30000ms");
  assert.equal(d.diagnosis, DIAGNOSIS_LABELS.networkTimeout);
  assert.ok(d.matchedEvidence.length > 0);
});

test("diagnoseFromEvidence: permission vs generic command failure", () => {
  assert.equal(diagnoseFromEvidence("Error: permission denied writing to /tmp").diagnosis, DIAGNOSIS_LABELS.permission);
  assert.equal(diagnoseFromEvidence("process exited with code 1").diagnosis, DIAGNOSIS_LABELS.commandFailed);
});

test("diagnoseFromEvidence: no match yields Not identified yet, never a guess", () => {
  const d = diagnoseFromEvidence("something completely unrelated happened");
  assert.equal(d.diagnosis, DIAGNOSIS_LABELS.notIdentified);
  assert.deepEqual(d.matchedEvidence, ["None"]);
  assert.ok(d.diagnosisExplanation);
});

test("diagnoseFromEvidence: empty/null evidence yields Not identified yet", () => {
  assert.equal(diagnoseFromEvidence(null).diagnosis, DIAGNOSIS_LABELS.notIdentified);
  assert.equal(diagnoseFromEvidence("").diagnosis, DIAGNOSIS_LABELS.notIdentified);
});

test("humanizeTimestamp never renders a raw ISO string as the primary label, and always includes seconds + an explicit offset label", () => {
  const iso = new Date().toISOString();
  const label = humanizeTimestamp(iso);
  assert.doesNotMatch(label, /\d{4}-\d{2}-\d{2}T/);
  assert.match(label, /^(Today|Tomorrow|Yesterday|[A-Z][a-z]{2} \d{1,2}, \d{4})/);
  assert.match(label, /:\d{2}:\d{2}\s?(AM|PM) UTC$/, "a UTC instant is shown explicitly as UTC, never in the browser zone");
  assert.equal(humanizeTimestamp("unknown"), "Unknown");
  assert.equal(humanizeTimestamp(null), "Unknown");
});

// --- Story #41 / Task #51: Email intake diagnosis from the structured failureClass ---
// Fixtures are shaped like the real GET /schedulers payload (occurrence.latest.failureClass).

function emailEntry(failureClass, { errorMessage = null, status = "failed" } = {}) {
  return {
    name: "gmail-intake",
    configured: { enabled: true, pollIntervalMinutes: 5 },
    occurrence: trustedFailureOccurrence(status, failureClass, errorMessage),
  };
}

function emailIssue(entry) {
  return buildHealthIssues(schedulersResult([entry])).find((i) => i.id === "email-intake");
}

test("every auth failure class renders the authentication diagnosis with the renewal action", () => {
  for (const cls of ["auth_invalid_grant", "auth_missing_credentials", "auth_other"]) {
    const email = emailIssue(emailEntry(cls, { errorMessage: "original cause text" }));
    assert.equal(email.title, "Email intake authentication failed", cls);
    assert.equal(email.diagnosis, DIAGNOSIS_LABELS.emailAuth, cls);
    assert.deepEqual(email.matchedEvidence, [`failureClass: ${cls}`], cls);
    assert.ok(email.diagnosisExplanation, cls);
    assert.match(email.evidence, /original cause text/, "the original cause stays visible as evidence text");
    assert.ok(email.actions.some((a) => a.label === "Renew email access"), cls);
  }
});

test("network failure renders a connectivity diagnosis and does NOT offer OAuth renewal", () => {
  const email = emailIssue(emailEntry("network", { errorMessage: "ENOTFOUND: getaddrinfo ENOTFOUND oauth2.googleapis.com" }));
  assert.equal(email.severity, "error");
  assert.equal(email.diagnosis, DIAGNOSIS_LABELS.providerUnreachable);
  assert.equal(email.title, "Email intake could not reach Gmail");
  assert.deepEqual(email.matchedEvidence, ["failureClass: network"]);
  assert.match(email.diagnosisExplanation, /no renewal is needed/);
  assert.equal(email.actions.some((a) => /renew/i.test(a.label)), false);
  assert.ok(email.actions.some((a) => a.kind === "diagnostic"));
});

test("unknown class and a missing class stay generic: 'Not identified yet', generic title", () => {
  for (const cls of ["unknown", null]) {
    const email = emailIssue(emailEntry(cls, { errorMessage: "boom" }));
    assert.equal(email.title, "Email intake failed", String(cls));
    assert.equal(email.diagnosis, DIAGNOSIS_LABELS.notIdentified, String(cls));
    assert.deepEqual(email.matchedEvidence, ["None"], String(cls));
  }
});

test("free-text invalid_grant with NO failureClass no longer produces an authentication diagnosis (no regex over text)", () => {
  const email = emailIssue(emailEntry(null, { errorMessage: "invalid_grant: Token has been expired or revoked." }));
  assert.equal(email.diagnosis, DIAGNOSIS_LABELS.notIdentified);
  assert.notEqual(email.title, "Email intake authentication failed");
  assert.deepEqual(email.matchedEvidence, ["None"]);
});

test("a class on a stale/no-evidence entry does not become a current diagnosis (freshness gate unchanged)", () => {
  const entry = emailEntry("auth_invalid_grant");
  entry.occurrence = { evaluatedAt: new Date().toISOString(), evidenceState: "no_evidence", latest: null };
  const email = emailIssue(entry);
  assert.equal(email.diagnosis, DIAGNOSIS_LABELS.notIdentified);
});

test("the web FAILURE_CLASSES mirror never drifts from the API contract module (app/src/gmail-failure.ts)", async () => {
  const web = await import("../../../src/lib/operational/dashboard-status.ts");
  const contract = await import("../../../src/gmail-failure.ts");
  assert.deepEqual([...web.FAILURE_CLASSES], [...contract.FAILURE_CLASSES]);
});

test("a scheduler disabled by configuration is Disabled, not Healthy, and never raises the overall state", () => {
  const result = schedulersResult([
    { name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 10 }, occurrence: ranAt(new Date().toISOString()) },
    { name: "scan", configured: { enabled: false, pollIntervalMinutes: 360 } },
    { name: "rank", configured: { enabled: false, pollIntervalMinutes: 360 } },
    { name: "discovery", configured: { enabled: false, pollIntervalMinutes: 1440 } },
  ]);
  const systems = buildMonitoredSystems(result, { state: "ok", data: { total: 3, lastRunAt: new Date().toISOString() } });
  for (const id of ["scan", "rank", "discovery"]) {
    const s = systems.find((x) => x.id === id);
    assert.equal(s.disabled, true, `${id} must be flagged disabled`);
    assert.equal(s.issue, null);
    assert.match(s.impact, /Disabled/);
  }
  assert.notEqual(systems.find((x) => x.id === "email-intake").disabled, true, "an enabled healthy scheduler is not disabled");
  const counts = countBySeverity(systems);
  assert.equal(counts.disabled, 3);
  assert.equal(counts.healthy, 2, "only enabled healthy systems (email intake, database) are Healthy");
  assert.equal(overallHealthState(counts), "clear", "disabled systems never raise the overall state");
});

test("a disabled scheduler with no evidence is never Critical", () => {
  const systems = buildMonitoredSystems(schedulersResult([{ name: "scan", configured: { enabled: false, pollIntervalMinutes: 360 } }]), null);
  assert.equal(systems.find((x) => x.id === "scan").severity, "ok");
});

// --- ADR-0039 follow-up: Enabled -> waiting for first run, Health wording ----
test("Health: a re-enabled Email intake with only pre-enable evidence is Unknown 'waiting for its first run', not the old auth failure", () => {
  const iso = (m) => new Date(Date.now() - m * 60_000).toISOString();
  const started = iso(30);
  const schedulers = schedulersResult([{
    name: "gmail-intake",
    configured: { enabled: true, desiredChangedAt: iso(2), pollIntervalMinutes: 10 },
    occurrence: { evaluatedAt: iso(0), evidenceState: "ok", latest: { scheduledFor: started, expectedBy: null, status: "failed", startedAt: started, finishedAt: started, durationMs: 1, runId: "r", exitCode: 10, errorMessage: "invalid_grant", failureClass: "auth_invalid_grant", logRef: null, updatedAt: started } },
  }]);
  const issues = buildHealthIssues(schedulers);
  const email = issues.find((i) => i.id === "email-intake");
  assert.ok(email);
  assert.equal(email.severity, "unknown");
  assert.match(email.title, /waiting for its first run/);
  assert.equal(email.diagnosis, "Waiting for first run");
  assert.doesNotMatch(email.title, /authentication failed/);
});

// Story #131: every failure class the backend can record must render a specific, provider-neutral
// diagnosis; a class added to FAILURE_CLASSES without a rule here must fail this test, not ship as a
// blank or generic issue.
import { FAILURE_CLASSES } from "../../../src/lib/operational/dashboard-status.ts";
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

const EXPECTED_CLASS_RENDERING = {
  auth_invalid_grant: { diagnosis: DIAGNOSIS_LABELS.emailAuth, renew: true },
  auth_missing_credentials: { diagnosis: DIAGNOSIS_LABELS.emailAuth, renew: true },
  auth_malformed_credentials: { diagnosis: DIAGNOSIS_LABELS.emailAuth, renew: true },
  auth_other: { diagnosis: DIAGNOSIS_LABELS.emailAuth, renew: true },
  auth_invalid_client: { diagnosis: DIAGNOSIS_LABELS.clientRejected, renew: false },
  network: { diagnosis: DIAGNOSIS_LABELS.providerUnreachable, renew: false },
  network_dns: { diagnosis: DIAGNOSIS_LABELS.dnsFailure, renew: false },
  timeout: { diagnosis: DIAGNOSIS_LABELS.requestTimeout, renew: false },
  provider_rate_limited: { diagnosis: DIAGNOSIS_LABELS.rateLimited, renew: false },
  provider_unavailable: { diagnosis: DIAGNOSIS_LABELS.providerUnavailable, renew: false },
  provider_error: { diagnosis: DIAGNOSIS_LABELS.providerResponse, renew: false },
  local_dependency: { diagnosis: DIAGNOSIS_LABELS.localDependency, renew: false },
  internal_error: { diagnosis: DIAGNOSIS_LABELS.internalError, renew: false },
  unknown: { diagnosis: DIAGNOSIS_LABELS.notIdentified, renew: true },
};

test("every failure class has an explicit rendering: diagnosis, evidence, explanation, renewal only where it is a remedy", () => {
  assert.deepEqual(Object.keys(EXPECTED_CLASS_RENDERING).sort(), [...FAILURE_CLASSES].sort(), "a new failure class needs a rendering rule and a line here");
  for (const cls of FAILURE_CLASSES) {
    const want = EXPECTED_CLASS_RENDERING[cls];
    const email = emailIssue(emailEntry(cls, { errorMessage: "cause text" }));
    assert.equal(email.diagnosis, want.diagnosis, cls);
    assert.ok(email.title.length > 0 && email.diagnosisExplanation, cls);
    assert.equal(email.severity, "error", cls);
    assert.equal(email.actions.some((a) => a.label === "Renew email access"), want.renew, `${cls} renewal action`);
    if (cls !== "unknown") assert.deepEqual(email.matchedEvidence, [`failureClass: ${cls}`], cls);
  }
});

test("the provider name in the class explanations and titles comes from the monitored-systems registry, never a literal", () => {
  // network_dns / provider_* / timeout mention the provider; they must carry the registry's name.
  for (const cls of ["network", "network_dns", "timeout", "provider_rate_limited", "provider_unavailable", "provider_error"]) {
    const email = emailIssue(emailEntry(cls));
    assert.equal(email.provider, "Gmail", cls);
    assert.match(`${email.title} ${email.diagnosisExplanation}`, /Gmail/, `${cls} names the registry provider`);
  }
});

test("healthUnits: every Health card counts once, so a critical queue is never hidden behind healthy jobs", () => {
  const systems = [{ id: "scan", name: "ATS Source Scan", severity: "ok" as const, evidence: "Last run OK." }];
  const components = [
    { id: "ats-source-scan", name: "ATS Source Scan", status: "ok" as const, reason: "", schedulerKey: "scan" },
    { id: "unified-intake-queue", name: "Unified Intake Queue", status: "error" as const, reason: "3 item(s) failed", schedulerKey: null },
    { id: "scheduler-heartbeat", name: "Scheduler heartbeat", status: "idle" as const, reason: "No scheduled job is enabled." },
  ];
  const units = healthUnits(systems, components);
  assert.deepEqual(units.map((u) => u.id), ["scan", "unified-intake-queue", "scheduler-heartbeat"]);
  const overview = systemsOverview(units);
  assert.deepEqual(overview.counts, { critical: 1, attention: 0, unknown: 0, healthy: 1, disabled: 1 });
  assert.equal(overview.state, "issues");
  assert.deepEqual(badgeCount(overview.counts), { count: 1, color: "red" });
});
