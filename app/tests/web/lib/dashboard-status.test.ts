// Run: node --test tests/lib/dashboard-status.test.ts
import { systemDay, systemMinutesOfDay, systemWallClockToInstant } from "../../../src/lib/operational/system-clock.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  schedulerPillStatus,
  computeNextAction,
  isWithinActiveWindow,
  isFailureEvidenceFresh,
} from "../../../src/lib/operational/dashboard-status.ts";
import { ranAt } from "../../support/scheduler-occurrence.ts";

test("scheduler pill is unknown (not ok) when observability API is unreachable", () => {
  const result = { state: "unreachable", reason: "timed out after 8s" };
  const { status } = schedulerPillStatus(result, "gmail-intake");
  assert.equal(status, "unknown");
});

test("scheduler pill is idle when configured but disabled — never a fake ok", () => {
  const result = {
    state: "ok",
    data: { schedulers: [{ name: "discovery", configured: { enabled: false } }] },
  };
  const { status } = schedulerPillStatus(result, "discovery");
  assert.equal(status, "idle");
});

test("scheduler pill is attention when enabled but never observed running", () => {
  const result = {
    state: "ok",
    data: { schedulers: [{ name: "rank", configured: { enabled: true, pollIntervalMinutes: 60 } }] },
  };
  const { status, detail } = schedulerPillStatus(result, "rank");
  assert.equal(status, "attention");
  assert.match(detail, /no recent run observed/);
});

test("scheduler pill is ok when the last run is well within its poll interval", () => {
  const recent = new Date(Date.now() - 5 * 60_000).toISOString();
  const result = {
    state: "ok",
    data: { schedulers: [{ name: "scan", configured: { enabled: true, pollIntervalMinutes: 30 }, occurrence: ranAt(recent) }] },
  };
  const { status } = schedulerPillStatus(result, "scan");
  assert.equal(status, "ok");
});

test("scheduler pill is attention when the last run is far past its poll interval", () => {
  const stale = new Date(Date.now() - 500 * 60_000).toISOString();
  const result = {
    state: "ok",
    data: { schedulers: [{ name: "scan", configured: { enabled: true, pollIntervalMinutes: 30 }, occurrence: ranAt(stale) }] },
  };
  const { status } = schedulerPillStatus(result, "scan");
  assert.equal(status, "attention");
});

// --- Task #517 (ADR-0029): Health freshness/trust rule ---------------------
// Corrected round: the rule's PRIMARY (and only) source is the real
// occurrence contract (occurrence.evidenceState + occurrence.latest.status)
// from Task #516/REP-0040 — never log-tail timestamps, which were
// an insufficient proxy in the prior round.

function occ(evidenceState, latest = null) {
  return { evaluatedAt: new Date().toISOString(), evidenceState, latest };
}

test("no occurrence field at all is never trusted as current — same as no_evidence, never masked", () => {
  const entry = { name: "scan", configured: { enabled: true, pollIntervalMinutes: 10 } };
  assert.equal(isFailureEvidenceFresh(entry), false);
});

test("occurrence.evidenceState 'no_evidence' is never trusted as current", () => {
  const entry = {
    name: "gmail-intake",
    configured: { enabled: true, pollIntervalMinutes: 5 },
    occurrence: occ("no_evidence"),
  };
  assert.equal(isFailureEvidenceFresh(entry), false);
});

test("occurrence.evidenceState 'ok' with a terminal 'completed' status is trusted as current evidence", () => {
  const entry = {
    name: "gmail-intake",
    configured: { enabled: true, pollIntervalMinutes: 5 },
    occurrence: occ("ok", { scheduledFor: new Date().toISOString(), expectedBy: null, status: "completed", startedAt: null, finishedAt: new Date().toISOString(), durationMs: 100, runId: "occ-1", exitCode: 0, errorMessage: null, logRef: null, updatedAt: new Date().toISOString() }),
  };
  assert.equal(isFailureEvidenceFresh(entry), true, "a real terminal occurrence record must win regardless of the legacy log-tail proxy");
});

test("occurrence.evidenceState 'ok' trusts every persisted status (running/completed/failed) — Task #31 closing addendum trimmed the set to only real execution-attempt facts, so none of them need filtering out", () => {
  for (const status of ["running", "completed", "failed"]) {
    const entry = {
      name: "rank",
      configured: { enabled: true, pollIntervalMinutes: 5 },
      occurrence: occ("ok", { scheduledFor: new Date().toISOString(), expectedBy: null, status, startedAt: null, finishedAt: null, durationMs: null, runId: null, exitCode: null, errorMessage: null, logRef: null, updatedAt: new Date().toISOString() }),
    };
    assert.equal(isFailureEvidenceFresh(entry), true, `status '${status}' is real evidence, must grant current-diagnosis trust`);
  }
});


test("schedulerPillStatus trusts a failed run as current error when occurrence evidence proves a resolved run", () => {
  const result = {
    state: "ok",
    data: {
      schedulers: [
        {
          name: "gmail-intake",
          configured: { enabled: true, pollIntervalMinutes: 5 },
          occurrence: occ("ok", { scheduledFor: new Date().toISOString(), expectedBy: null, status: "failed", startedAt: null, finishedAt: new Date().toISOString(), durationMs: 500, runId: "occ-2", exitCode: 1, errorMessage: "invalid_grant", logRef: null, updatedAt: new Date().toISOString() }),
        },
      ],
    },
  };
  const { status } = schedulerPillStatus(result, "gmail-intake");
  assert.equal(status, "error");
});



// Taiga #520: Unknown must block the "SCOPE is running" claim — it means
// the system doesn't know whether it's running correctly, which is not the
// same as "known to be fine". Idle (deliberately disabled) is the one
// status that stays silent, since toCanonical() reads it as healthy.


test("next action priority: blocking error beats everything else", () => {
  const action = computeNextAction({ hasBlockingError: true, overdueFollowups: 3, awaitingDecision: 5, freshUnevaluated: 2 });
  assert.equal(action.id, "blocking");
});

test("next action priority: overdue follow-ups beat awaiting-decision", () => {
  const action = computeNextAction({ hasBlockingError: false, overdueFollowups: 1, awaitingDecision: 5, freshUnevaluated: 2 });
  assert.equal(action.id, "followups");
});

test("next action falls back to 'caught up' when nothing is pending", () => {
  const action = computeNextAction({ hasBlockingError: false, overdueFollowups: 0, awaitingDecision: 0, freshUnevaluated: 0 });
  assert.equal(action.id, "clear");
  assert.equal(action.title, "You're caught up");
});



test("scheduler outside its configured active window is OK, not falsely overdue", () => {
  // Build a window guaranteed to exclude the real current wall-clock time
  // (a 2h slot starting 4h from now), so this doesn't depend on what hour
  // the test happens to run at.
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const fmt = (d) => `${pad(Math.floor(systemMinutesOfDay(d) / 60))}:${pad(systemMinutesOfDay(d) % 60)}`; // ET wall clock
  const windowStart = fmt(new Date(now.getTime() + 4 * 60 * 60_000));
  const windowEnd = fmt(new Date(now.getTime() + 6 * 60 * 60_000));
  const stale = new Date(now.getTime() - 500 * 60_000).toISOString();
  const result = {
    state: "ok",
    data: {
      schedulers: [
        {
          name: "gmail-intake",
          configured: { enabled: true, pollIntervalMinutes: 60, activeWindowStart: windowStart, activeWindowEnd: windowEnd },
          occurrence: ranAt(stale),
        },
      ],
    },
  };
  const { status, detail } = schedulerPillStatus(result, "gmail-intake");
  assert.equal(status, "ok");
  assert.match(detail, /outside active window/);
});

test("scheduler overdue INSIDE its active window is attention, with cause/impact/next-step in the detail", () => {
  // Build a window guaranteed to contain the real current wall-clock time
  // (±1h), so the assertion doesn't depend on what hour the test happens to
  // run at.
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const fmt = (d) => `${pad(Math.floor(systemMinutesOfDay(d) / 60))}:${pad(systemMinutesOfDay(d) % 60)}`; // ET wall clock, not the host zone
  const windowStart = fmt(new Date(now.getTime() - 60 * 60_000));
  const windowEnd = fmt(new Date(now.getTime() + 60 * 60_000));
  const stale = new Date(now.getTime() - 500 * 60_000).toISOString();
  const result = {
    state: "ok",
    data: {
      schedulers: [
        {
          name: "gmail-intake",
          configured: { enabled: true, pollIntervalMinutes: 60, activeWindowStart: windowStart, activeWindowEnd: windowEnd },
          occurrence: ranAt(stale),
        },
      ],
    },
  };
  const { status, detail } = schedulerPillStatus(result, "gmail-intake");
  assert.equal(status, "attention");
  assert.match(detail, /overdue since/);
  assert.match(detail, /next step/);
});

test("scheduler with no configured window falls back to Unknown, never a guessed cadence label", () => {
  const result = {
    state: "ok",
    data: {
      schedulers: [{ name: "scan", configured: { enabled: true }, occurrence: ranAt(new Date().toISOString()) }],
    },
  };
  const { status, detail } = schedulerPillStatus(result, "scan");
  assert.equal(status, "unknown");
  assert.match(detail, /schedule window unavailable/);
});

test("isWithinActiveWindow returns null (unknown) when the window isn't configured", () => {
  assert.equal(isWithinActiveWindow({ enabled: true }), null);
});

test("isWithinActiveWindow handles a same-day window correctly", () => {
  // The window is read on the system-zone (ET) wall clock, whatever the host zone is.
  const inside = new Date(systemWallClockToInstant(systemDay(), 10, 0));
  const outside = new Date(systemWallClockToInstant(systemDay(), 22, 0));
  const cfg = { enabled: true, activeWindowStart: "08:00", activeWindowEnd: "20:00" };
  assert.equal(isWithinActiveWindow(cfg, inside), true);
  assert.equal(isWithinActiveWindow(cfg, outside), false);
});


// Story #41 / Task #51: the real /schedulers occurrence.latest now carries failureClass.
// The freshness/trust rule must be unaffected by it: a fresh failed occurrence with a
// class is a current error, regardless of which class, and a class with no occurrence
// evidence never makes the pill an error.
test("schedulerPillStatus is unchanged by occurrence.latest.failureClass (freshness rule untouched)", () => {
  const now = new Date().toISOString();
  const latest = (failureClass) => ({ scheduledFor: now, expectedBy: null, status: "failed", startedAt: now, finishedAt: now, durationMs: 500, runId: "occ-fc", exitCode: 10, errorMessage: "invalid_grant", failureClass, logRef: null, updatedAt: now });
  const entry = (occurrence) => ({ name: "gmail-intake", configured: { enabled: true, pollIntervalMinutes: 5 }, occurrence });
  for (const cls of ["auth_invalid_grant", "network", "unknown", null]) {
    const fresh = schedulerPillStatus({ state: "ok", data: { schedulers: [entry({ evaluatedAt: now, evidenceState: "ok", latest: latest(cls) })] } }, "gmail-intake");
    assert.equal(fresh.status, "error", String(cls));
  }
});

// --- Enabled -> waiting for first run (ADR-0039 follow-up), all four jobs ----
import { isAwaitingFirstRunSinceEnable } from "../../../src/lib/operational/dashboard-status.ts";
// The project timezone is configuration; these tests pin one configured zone as their fixture (config-driven-timezone.test.ts covers others).
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

const JOBS = ["gmail-intake", "scan", "rank", "discovery"] as const;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
function entryFor(name: (typeof JOBS)[number], { desiredChangedAt, occurrenceStartedMinAgo, status = "failed", failureClass = "auth_invalid_grant" }: { desiredChangedAt: string | null | undefined; occurrenceStartedMinAgo?: number; status?: string; failureClass?: string | null }) {
  const startedAt = occurrenceStartedMinAgo === undefined ? null : ago(occurrenceStartedMinAgo);
  return {
    name,
    configured: { enabled: true, desiredChangedAt, pollIntervalMinutes: 10 },
    occurrence: {
      evaluatedAt: ago(0),
      evidenceState: startedAt ? "ok" : "no_evidence",
      latest: startedAt ? { scheduledFor: startedAt, expectedBy: null, status, startedAt, finishedAt: startedAt, durationMs: 1, runId: "r", exitCode: status === "failed" ? 10 : 0, errorMessage: null, failureClass, logRef: null, updatedAt: startedAt } : null,
    },
  };
}

for (const name of JOBS) {
  test(`${name}: re-enabled after a failure with no run since -> unknown, never the pre-disable Critical/Healthy`, () => {
    const result = { state: "ok", data: { schedulers: [entryFor(name, { desiredChangedAt: ago(2), occurrenceStartedMinAgo: 30 })] } };
    const { status, detail } = schedulerPillStatus(result, name);
    assert.equal(status, "unknown");
    assert.match(detail, /waiting for first run/);
  });

  test(`${name}: re-enabled after a SUCCESS with no run since -> also unknown (old health is not current health)`, () => {
    const result = { state: "ok", data: { schedulers: [entryFor(name, { desiredChangedAt: ago(2), occurrenceStartedMinAgo: 30, status: "completed", failureClass: null })] } };
    assert.equal(schedulerPillStatus(result, name).status, "unknown");
  });

  test(`${name}: first run AFTER the enable decides -> failure is Critical/Attention, success is ok`, () => {
    const failed = { state: "ok", data: { schedulers: [entryFor(name, { desiredChangedAt: ago(20), occurrenceStartedMinAgo: 5 })] } };
    assert.equal(schedulerPillStatus(failed, name).status, name === "gmail-intake" ? "error" : "attention");
    const ok = { state: "ok", data: { schedulers: [entryFor(name, { desiredChangedAt: ago(20), occurrenceStartedMinAgo: 5, status: "completed", failureClass: null })] } };
    assert.equal(schedulerPillStatus(ok, name).status, "ok");
  });

  test(`${name}: re-enabled and no occurrence at all -> unknown waiting for first run`, () => {
    const result = { state: "ok", data: { schedulers: [entryFor(name, { desiredChangedAt: ago(1) })] } };
    assert.equal(schedulerPillStatus(result, name).status, "unknown");
  });
}

test("unknown enable history (NULL enabled_changed_at) invalidates nothing — legacy rows behave as before", () => {
  const e = entryFor("gmail-intake", { desiredChangedAt: null, occurrenceStartedMinAgo: 30 });
  assert.equal(isAwaitingFirstRunSinceEnable(e), false);
  assert.equal(schedulerPillStatus({ state: "ok", data: { schedulers: [e] } }, "gmail-intake").status, "error");
});

test("a disabled job is Disabled (idle), not waiting-for-first-run", () => {
  const e = entryFor("scan", { desiredChangedAt: ago(1), occurrenceStartedMinAgo: 30 });
  e.configured.enabled = false;
  assert.equal(schedulerPillStatus({ state: "ok", data: { schedulers: [e] } }, "scan").status, "idle");
});

test("isFailureEvidenceFresh is false while awaiting the first run, so Health cannot show the old diagnosis as current", () => {
  assert.equal(isFailureEvidenceFresh(entryFor("gmail-intake", { desiredChangedAt: ago(2), occurrenceStartedMinAgo: 30 })), false);
  assert.equal(isFailureEvidenceFresh(entryFor("gmail-intake", { desiredChangedAt: ago(40), occurrenceStartedMinAgo: 30 })), true);
});
