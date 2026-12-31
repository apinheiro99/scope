// GENERATED MIRROR of src/lib/operational/dashboard-status.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// Pure status logic for the Dashboard command-center screen (Story: Add
// Dashboard command center as SCOPE landing page). Kept side-effect-free and
// framework-free so it's cheap to unit test: every function takes already-
// fetched data and returns a verdict, never fetches anything itself.
//
// Hard rule (product spec): never invent a status. Every branch below either
// derives from a real signal or falls back to "unknown" — there is no code
// path that prints "ok" without evidence.

import type { ObservabilityResult } from "./observability-result.ts";
import { humanizeTimestamp } from "./format-time.ts";
import { offsetMinutesOf, systemMinutesOfDay } from "./system-clock.ts";
import type { SchedulerName } from "./monitored-systems.ts";

export type PillStatus = "ok" | "attention" | "error" | "unknown" | "idle";

// Task #516/#517 (ADR-0029): the real per-occurrence evidence contract from
// `scheduler_occurrences` (migration v16), served additively by
// GET /schedulers. This — not a log tail — is the only
// source Health's freshness/trust rule (isOccurrenceEvidenceFresh below)
// consumes. `latest` is null and `evidenceState` is "no_evidence" for every
// job until #449-#453 write occurrence rows; a DB read failure on the
// backend is a real 500, never silently reported here as "no_evidence".
export type OccurrenceStatus = "running" | "completed" | "failed";

// Mirror of the API contract in app/src/gmail-failure.ts (documented in
// app/docs/ARCHITECTURE.md#observability-api-contract). web/ is a separate package with its
// own build root, so it cannot import app/src; a test (health-issues.test.ts)
// asserts this list never drifts from the contract module.
// Mirrors src/gmail-failure.ts FAILURE_CLASSES (the web app cannot import src/); tests/gmail/gmail-failure.test.ts guards that the two lists never drift.
export const FAILURE_CLASSES = [
  "auth_invalid_grant", "auth_missing_credentials", "auth_malformed_credentials", "auth_invalid_client", "auth_other",
  "network", "network_dns", "timeout",
  "provider_rate_limited", "provider_unavailable", "provider_error",
  "local_dependency", "internal_error", "unknown",
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export type OccurrenceEvidence = {
  evaluatedAt: string;
  latest: {
    scheduledFor: string;
    expectedBy: string | null;
    status: OccurrenceStatus;
    startedAt: string | null;
    finishedAt: string | null;
    durationMs: number | null;
    runId: string | null;
    exitCode: number | null;
    errorMessage: string | null;
    /** Structured reason the run failed (contract: src/gmail-failure.ts); null unless failed and reported. */
    failureClass: FailureClass | null;
    logRef: string | null;
    updatedAt: string;
  } | null;
  evidenceState: "ok" | "no_evidence";
};

/** Mirror of the contract in src/gmail-access.ts. */
export type GmailPermission = "none" | "read" | "organize" | "unknown";

/** How each Gmail permission reads in the UI; `action` is what the user has to do, when anything. */
export const GMAIL_ACCESS_VIEW: Record<GmailPermission, { tone: "good" | "warn" | "bad" | "muted"; state: string; permission: string; action?: string }> = {
  organize: { tone: "good", state: "Connected", permission: "Read and organize" },
  read: { tone: "warn", state: "Action required", permission: "Read only", action: "Authorize again to let SCOPE file e-mails. Reading keeps working meanwhile." },
  none: { tone: "bad", state: "Not connected", permission: "None", action: "Authorize Gmail to let SCOPE read your job emails." },
  unknown: { tone: "muted", state: "Unknown", permission: "Could not be read" },
};

export type SchedulerEntry = {
  name: SchedulerName;
  configured: {
    enabled: boolean;
    /** ISO time of the last REAL Enabled/Disabled flip (runtime_modules.desired_changed_at); null/absent = history unknown. */
    desiredChangedAt?: string | null;
    mode?: "interval" | "daily";
    pollIntervalMinutes?: number;
    dailyTime?: string | null; // "HH:MM", local time — daily mode only
    activeWindowStart?: string; // "HH:MM", local time — interval mode only
    activeWindowEnd?: string; // "HH:MM", local time — interval mode only
  };
  occurrence?: OccurrenceEvidence;
  /** gmail-intake only: when its credential in SecretStore was last written (Story #43). */
  credential?: { updatedAt: string | null; permission?: GmailPermission };
  /** gmail-intake only: last result of moving finished mail into the "Scope" labels (contract: src/gmail-filing.ts); null before the first one. */
  filing?: { state: "ok" | "consent_needed" | "failed"; at: string; detail?: string } | null;
};

/** When the latest recorded occurrence finished (or started, while it runs), or the literal "unknown" when there is none.
 *  Read from `occurrence.latest` — the only source of last-run facts. */
export function lastRunAt(entry: SchedulerEntry): string {
  const latest = entry.occurrence?.latest;
  return latest?.finishedAt ?? latest?.startedAt ?? "unknown";
}

/** Whether the latest recorded occurrence failed. False (never a guess of "ok") when there is none. */
export function didLastRunFail(entry: SchedulerEntry): boolean {
  return entry.occurrence?.latest?.status === "failed";
}

/** The error text the latest occurrence recorded, or null. */
export function lastRunExcerpt(entry: SchedulerEntry): string | null {
  return entry.occurrence?.latest?.errorMessage ?? null;
}

/** True only when the backend/job itself recorded a run in progress right
 *  now — sourced from `occurrence` (Task #31 closing addendum retired the
 *  old parallel `runState` slot, never populated by any real writer since
 *  the initial Task #31 pass), never derived from a schedule or clock
 *  comparison. */
export function isRunning(entry: SchedulerEntry | undefined | null): boolean {
  return entry?.occurrence?.evidenceState === "ok" && entry.occurrence.latest?.status === "running";
}

export type SchedulersData = { schedulers: SchedulerEntry[]; /** Server-generated stamp of this read (Task #879). */ asOf?: string };

/** A scheduler is "attention" once its last observed run is more than this
 *  many multiples of its own poll interval in the past — i.e. it has missed
 *  at least a couple of cycles, not just landed a minute late. Only applied
 *  while the scheduler's own active window says it should be running right
 *  now; outside the window, silence is expected, not a fault. */
const MISSED_CYCLES_THRESHOLD = 3;

function minutesSince(iso: string): number | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return (Date.now() - t) / 60_000;
}

function parseHHMM(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Whether `now` falls inside the scheduler's configured active window
 *  (server wall clock, HH:MM–HH:MM, start inclusive / end exclusive). Returns null
 *  — "can't tell" — when the window isn't configured or isn't parseable, so
 *  callers fall back to Unknown rather than assuming always-on. */
export function isWithinActiveWindow(
  configured: SchedulerEntry["configured"],
  now: Date = new Date(),
  /** Server-stamped asOf of the same read: its offset is the server wall clock the window is written in (Task #879). */
  asOf?: string | null,
): boolean | null {
  const { activeWindowStart, activeWindowEnd } = configured;
  if (!activeWindowStart || !activeWindowEnd) return null;
  const start = parseHHMM(activeWindowStart);
  const end = parseHHMM(activeWindowEnd);
  if (start === null || end === null) return null;
  const minutesOfDay = systemMinutesOfDay(now, offsetMinutesOf(asOf) ?? undefined);
  if (start <= end) return minutesOfDay >= start && minutesOfDay < end;
  // window wraps past midnight (e.g. 22:00–06:00)
  return minutesOfDay >= start || minutesOfDay < end;
}

/** Whether a recorded failure (`didLastRunFail()`) may be trusted as a CURRENT
 *  logical diagnosis — Task #517 (ADR-0029 freshness/trust rule), corrected
 *  to consume the real occurrence contract from #516/REP-0040 as its
 *  PRIMARY and ONLY source, per the explicit correction on this task: a
 *  proxy built from timestamps alone is not occurrence
 *  evidence and must not be used to grant freshness. A scheduler that
 *  stopped running altogether (the silent-failure incident this rule
 *  closes) must not keep presenting its last recorded failure as if it
 *  were still happening today; that is an Observability gap ("did the due
 *  occurrence even run?"), not proof the component is still logically
 *  broken.
 *
 *  Trusted only when `entry.occurrence.evidenceState === "ok"` AND a
 *  `latest` occurrence exists. `scheduler_occurrences.status` now has
 *  exactly 3 persisted values (running/completed/failed, Task #31 closing
 *  addendum) — every one of them proves a real execution attempt, so once
 *  evidence exists at all, its status needs no further filtering. No
 *  `occurrence` field at all or `evidenceState === "no_evidence"` means no
 *  reliable evidence — never masked by falling back to anything else.
 *  Exported so Health (lib/health-issues.ts) gates its diagnosis rendering
 *  off this same check, instead of re-deriving it — single source of truth
 *  for both Dashboard and Health. */
export function isFailureEvidenceFresh(entry: SchedulerEntry): boolean {
  const occ = entry.occurrence;
  return !!occ && occ.evidenceState === "ok" && !!occ.latest && !isAwaitingFirstRunSinceEnable(entry) && !isAwaitingRunSinceRenewal(entry);
}

/** Failure classes whose remedy is renewing the credential (the same set Health offers "Renew email access" for). */
const RENEWAL_REMEDY_CLASSES: readonly string[] = ["auth_invalid_grant", "auth_missing_credentials", "auth_malformed_credentials", "auth_other"];

/** True when the latest run failed for a reason renewing the access fixes and no renewal happened since. */
export function isRenewalNeeded(entry: SchedulerEntry): boolean {
  const latest = entry.occurrence?.latest;
  return latest?.status === "failed" && !!latest.failureClass && RENEWAL_REMEDY_CLASSES.includes(latest.failureClass) && !isAwaitingRunSinceRenewal(entry);
}

/** True when the credential was renewed AFTER the latest run failed for a reason renewal fixes: that failure is
 *  history, not the current state, until a later run says otherwise (Story #43, same idea as ADR-0039). A run that
 *  started after the renewal and failed again is NOT superseded. */
export function isAwaitingRunSinceRenewal(entry: SchedulerEntry): boolean {
  const renewedAt = entry.credential?.updatedAt;
  const latest = entry.occurrence?.latest;
  if (!renewedAt || !latest || latest.status !== "failed" || !latest.failureClass || !RENEWAL_REMEDY_CLASSES.includes(latest.failureClass)) return false;
  const renewed = Date.parse(renewedAt);
  const evidenceAt = Date.parse(latest.startedAt ?? latest.scheduledFor);
  return !Number.isNaN(renewed) && !Number.isNaN(evidenceAt) && evidenceAt < renewed;
}

/** True when the scheduler was (re-)enabled and no run has started since: any
 *  earlier occurrence predates the flip, so it is not evidence of the CURRENT
 *  state (ADR-0039). Applies to every job. A null/absent flip time means the
 *  history is unknown, so nothing is invalidated. */
export function isAwaitingFirstRunSinceEnable(entry: SchedulerEntry): boolean {
  const changedAt = entry.configured.desiredChangedAt;
  if (!entry.configured.enabled || !changedAt) return false;
  const flip = Date.parse(changedAt);
  if (Number.isNaN(flip)) return false;
  const latest = entry.occurrence?.latest;
  if (!latest) return true;
  const evidenceAt = Date.parse(latest.startedAt ?? latest.scheduledFor);
  return Number.isNaN(evidenceAt) || evidenceAt < flip;
}

/** Status for one named scheduler pill (Email intake / Discovery / Ranking),
 *  from the observability API's /schedulers payload. */
export function schedulerPillStatus(
  result: ObservabilityResult<SchedulersData> | null,
  name: SchedulerEntry["name"],
): { status: PillStatus; detail: string } {
  if (result === null) return { status: "unknown", detail: "loading…" };
  if (result.state === "unreachable") return { status: "unknown", detail: `observability API unreachable — ${result.reason}` };
  if (result.state === "error") return { status: "error", detail: result.reason };
  if (result.state === "no_data") return { status: "unknown", detail: result.reason };

  const entry = result.data.schedulers?.find((s) => s.name === name);
  if (!entry) return { status: "unknown", detail: `no '${name}' entry reported` };
  if (!entry.configured.enabled) return { status: "idle", detail: "configured but disabled" };
  if (isAwaitingFirstRunSinceEnable(entry)) {
    return { status: "unknown", detail: `Enabled ${humanizeTimestamp(entry.configured.desiredChangedAt as string)}, waiting for first run` };
  }

  if (isAwaitingRunSinceRenewal(entry)) {
    return { status: "unknown", detail: `Access renewed ${humanizeTimestamp(entry.credential?.updatedAt as string)}, after the last failure — waiting for the next run to confirm` };
  }

  // A recent log line is not proof of health — if that line records a failed
  // run, recency must not read as "ok". Checked first, ahead of the staleness
  // math below, since a fresh failure is worse than a stale unknown.
  //
  // Severity here depends on whether the failure blocks the main flow
  // (Critical) or only degrades it (Attention) — this is the single source
  // of truth both Dashboard (via this function) and Health
  // (lib/health-issues.ts, which reads this same status through
  // severityFromPill) key off of, so the same condition can't render as
  // Attention in one place and Critical in the other. Email intake failing
  // blocks new opportunities from entering the pipeline at all, so it's
  // Critical; the other schedulers degrade without fully stopping the
  // pipeline, so they stay Attention.
  if (didLastRunFail(entry)) {
    // Task #517: a failure is only a CURRENT logical diagnosis when its own
    // evidence is fresh enough to trust. A scheduler that silently stopped
    // running (never producing a new log line/run-state after the failure)
    // must degrade to unknown, not keep reporting yesterday's failure as
    // today's — that would be inventing freshness that doesn't exist.
    if (!isFailureEvidenceFresh(entry)) {
      const reason = !entry.occurrence || entry.occurrence.evidenceState === "no_evidence" ? "no scheduler occurrence evidence recorded yet" : `most recent occurrence status is '${entry.occurrence.latest?.status}', not evidence of a resolved run`;
      return {
        status: "unknown",
        detail: `the failure recorded on ${humanizeTimestamp(lastRunAt(entry))} cannot be confirmed as current — ${reason} (possible missed occurrence rather than an ongoing one)`,
      };
    }
    const status: PillStatus = name === "gmail-intake" ? "error" : "attention";
    return { status, detail: `the last run failed on ${humanizeTimestamp(lastRunAt(entry))}. Its log is in Monitored systems, on this page.` };
  }

  const withinWindow = isWithinActiveWindow(entry.configured, new Date(), result.data.asOf);
  const windowLabel =
    entry.configured.activeWindowStart && entry.configured.activeWindowEnd
      ? `${entry.configured.activeWindowStart}–${entry.configured.activeWindowEnd}`
      : null;

  if (lastRunAt(entry) === "unknown") {
    if (withinWindow === false) {
      return { status: "unknown", detail: `no run observed yet; outside its active window (${windowLabel ?? "schedule window unavailable"}) so this isn't overdue` };
    }
    return { status: "attention", detail: "enabled, but no recent run observed in its log — since first check, cause: log missing/empty" };
  }

  const age = minutesSince(lastRunAt(entry));
  if (age === null) return { status: "unknown", detail: `unparseable last-run timestamp (${lastRunAt(entry)})` };

  if (withinWindow === null) {
    // No configured window we can trust — never invent a cadence assumption.
    if (!entry.configured.pollIntervalMinutes) {
      return { status: "unknown", detail: `schedule window unavailable — last run ${Math.round(age)}m ago (estimated cadence unknown)` };
    }
    const staleAfter = entry.configured.pollIntervalMinutes * MISSED_CYCLES_THRESHOLD;
    if (age > staleAfter) {
      return {
        status: "attention",
        detail: `last run ${Math.round(age)}m ago, since ${humanizeTimestamp(new Date(Date.parse(lastRunAt(entry)) + staleAfter * 60_000).toISOString())} — expected every ~${entry.configured.pollIntervalMinutes}m (estimated, no active window configured); impact: intake may be stale; next step: open its log in Health`,
      };
    }
    return { status: "ok", detail: `last run ${Math.round(age)}m ago (estimated cadence)` };
  }

  if (withinWindow === false) {
    return { status: "ok", detail: `last run ${Math.round(age)}m ago; outside active window (${windowLabel}) so no run is expected right now` };
  }

  // Inside the active window, with a real configured cadence: apply the
  // missed-cycles rule. No configured pollIntervalMinutes -> Unknown, never
  // a silently-assumed cadence (there is no product default for this).
  if (!entry.configured.pollIntervalMinutes) {
    return { status: "unknown", detail: `no configured poll interval for ${name} — last run ${Math.round(age)}m ago, inside active window ${windowLabel}, but staleness can't be judged without expectedIntervalMinutes` };
  }
  const staleAfter = entry.configured.pollIntervalMinutes * MISSED_CYCLES_THRESHOLD;
  if (age > staleAfter) {
    const sinceIso = new Date(Date.parse(lastRunAt(entry)) + staleAfter * 60_000).toISOString();
    return {
      status: "attention",
      detail: `last run ${Math.round(age)}m ago inside active window ${windowLabel} — overdue since ${humanizeTimestamp(new Date(sinceIso).toISOString())}, expected every ~${entry.configured.pollIntervalMinutes}m; impact: new items may be missed; next step: open its log in Health`,
    };
  }
  return { status: "ok", detail: `last run ${Math.round(age)}m ago, within active window ${windowLabel}` };
}

export type NextAction = {
  id: "blocking" | "followups" | "decisions" | "ranking" | "clear";
  title: string;
  detail: string;
  ctaLabel: string;
  ctaHref: string;
  secondaryLabel?: string;
  secondaryHref?: string;
  tone: "ok" | "attention" | "error";
};

export function computeNextAction(input: {
  hasBlockingError: boolean;
  overdueFollowups: number;
  awaitingDecision: number;
  freshUnevaluated: number;
  // Same System/Diagnosis Health computed (lib/health-issues.ts's
  // worstHealthIssue) — never a separately invented sentence, so this card
  // can't drift from what Health says is actually wrong.
  blockingIssue?: { source: string; diagnosis: string; anchor: string } | null;
}): NextAction {
  if (input.hasBlockingError) {
    const issue = input.blockingIssue;
    return {
      id: "blocking",
      title: issue ? `Fix ${issue.source}` : "Fix blocking issue",
      detail: issue ? issue.diagnosis : "A component is reporting an explicit error — automation may be silently failing until it's resolved.",
      ctaLabel: "Open Health details",
      ctaHref: issue ? `/observability/health?issue=${issue.anchor}` : "/observability/health",
      tone: "error",
    };
  }
  if (input.overdueFollowups > 0) {
    return {
      id: "followups",
      title: "Handle overdue follow-ups",
      detail: `${input.overdueFollowups} follow-up${input.overdueFollowups === 1 ? " is" : "s are"} due — a nudge beats silence.`,
      ctaLabel: "View follow-ups",
      ctaHref: "/pipeline/followups",
      secondaryLabel: "Open Today",
      secondaryHref: "/today",
      tone: "attention",
    };
  }
  if (input.awaitingDecision > 0) {
    return {
      id: "decisions",
      title: "Review evaluated roles",
      detail: `${input.awaitingDecision} role${input.awaitingDecision === 1 ? " is" : "s are"} scored and waiting on your decision.`,
      ctaLabel: "Review evaluated roles",
      ctaHref: "/today",
      tone: "attention",
    };
  }
  if (input.freshUnevaluated > 0) {
    return {
      id: "ranking",
      title: "Run ranking",
      detail: `${input.freshUnevaluated} newly discovered role${input.freshUnevaluated === 1 ? "" : "s"} haven't been evaluated yet.`,
      ctaLabel: "Open Explore",
      ctaHref: "/explore",
      tone: "ok",
    };
  }
  return {
    id: "clear",
    title: "You're caught up",
    detail: "No blocking issues, no overdue follow-ups, nothing waiting on a decision.",
    ctaLabel: "Open Today",
    ctaHref: "/today",
    tone: "ok",
  };
}
