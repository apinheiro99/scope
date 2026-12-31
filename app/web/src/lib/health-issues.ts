// GENERATED MIRROR of src/lib/operational/health-issues.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// Health issue model — the actionable layer over the same /schedulers data
// Dashboard already reads (via lib/dashboard-status.ts). Deliberately small:
// no event system, no persistence, everything derived on-demand from
// whatever schedulers/sources report right now. Story "Add actionable
// Health Center for operational issues" (Taiga #357), diagnosis rules
// reworked to be fully deterministic by Story "Polish Health UX and add
// Email intake structured diagnostics" (Taiga #375).
//
// Honesty rule (product spec): never claim a cause we don't know, never
// claim a fix button works if it doesn't. Every issue below carries real
// impact/evidence text traceable to the same signals Dashboard/Observability
// already use — nothing here is invented. Diagnosis is a deterministic
// substring/regex match over the evidence text — never a confidence score,
// never a guess: if nothing matches, the diagnosis is explicitly
// "Not identified yet", never a fabricated "probable cause".
import type { ObservabilityResult } from "./observability-result.ts";
import { MONITORED_SYSTEM_DEFS, schedulerLabel, schedulerLogComponent, systemDefById, systemDefByScheduler } from "./monitored-systems.ts";
import { schedulerPillStatus, isFailureEvidenceFresh, lastRunAt, didLastRunFail, lastRunExcerpt, isAwaitingFirstRunSinceEnable, isAwaitingRunSinceRenewal, type PillStatus, type SchedulersData, type SchedulerEntry, type FailureClass } from "./dashboard-status.ts";
import { nextRunLabel } from "./schedule-model.ts";
import { humanizeTimestamp } from "./format-time.ts";

export type HealthSeverity = "ok" | "attention" | "error" | "unknown";

export type HealthAction = {
  label: string;
  href?: string; // present when this action navigates somewhere real
  kind: "primary" | "diagnostic";
  /** A button that runs a client-side flow instead of navigating to `href`. */
  intent?: "renew-email-access";
  disabled?: boolean;
  disabledReason?: string; // shown when disabled — never a fake-working button
};

export type HealthIssue = {
  id: string;
  source: string; // job/system name, e.g. "Email intake"
  provider?: string; // current provider behind the job, e.g. "Gmail" — shown as small subtext, never as the job's own name
  severity: HealthSeverity;
  title: string;
  impact: string;
  evidence: string;
  lastRunAt: string;
  diagnosis: string; // one of DIAGNOSIS_LABELS, deterministic from matchedEvidence
  matchedEvidence: string[]; // literal matched substrings, or ["None"]
  diagnosisExplanation?: string; // only set when diagnosis is "Not identified yet"
  actions: HealthAction[];
  anchor: string; // e.g. "email-intake" for /health#email-intake and /health?issue=email-intake
  logQuery: string | null; // querystring for /api/health/log, embedded directly in the drawer
  runId?: string | null; // real backend-confirmed run id (Taiga #400/#401), when known
  startedAt?: string | null;
  finishedAt?: string | null;
  disabled?: boolean; // read-only detail of a system turned off by configuration (neutral, not Healthy)
};

// --- Deterministic diagnosis engine ---------------------------------------
// Every pattern below is matched literally/regex against real evidence text
// (a scheduler log's last line, or the structured Email intake log excerpt)
// — never invented. The label a match maps to is one of a fixed, small
// vocabulary (DIAGNOSIS_LABELS); "Matched evidence" always shows the exact
// substring that matched, so a human can verify the classification.
export const DIAGNOSIS_LABELS = {
  emailAuth: "Email authentication failed",
  databaseLock: "Database lock detected",
  networkTimeout: "Network timeout detected",
  providerUnreachable: "Email provider unreachable",
  dnsFailure: "DNS resolution failed",
  requestTimeout: "Request timed out",
  clientRejected: "OAuth client rejected",
  rateLimited: "Provider rate limit reached",
  providerUnavailable: "Provider service unavailable",
  providerResponse: "Unexpected provider response",
  localDependency: "Local dependency unavailable",
  internalError: "Internal error",
  permission: "Permission problem detected",
  commandFailed: "Command failed",
  notIdentified: "Not identified yet",
  waitingFirstRun: "Waiting for first run",
  accessRenewed: "Access renewed, waiting for the next run",
} as const;

type DiagnosisLabel = (typeof DIAGNOSIS_LABELS)[keyof typeof DIAGNOSIS_LABELS];

type PatternRule = { re: RegExp; label: DiagnosisLabel };

// Order matters only for which label wins when a single line matches more
// than one bucket (rare) — first match wins. Every matched substring (not
// just the label) is surfaced in matchedEvidence.
const DIAGNOSIS_PATTERNS: PatternRule[] = [
  // Email / OAuth — deliberately does NOT include a bare "permission denied"
  // (per product spec: that phrase only means auth when the context is
  // clearly provider auth, which this deterministic matcher can't verify on
  // its own — so it stays out of this bucket to avoid a false "suspected").
  { re: /invalid_grant/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /refresh token/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /access token/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /token expired/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /\bunauthorized\b/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /\b401\b/, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /\bcredentials\b/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /gmail api auth/i, label: DIAGNOSIS_LABELS.emailAuth },
  { re: /\boauth\b/i, label: DIAGNOSIS_LABELS.emailAuth },

  // Database
  { re: /missing table/i, label: DIAGNOSIS_LABELS.databaseLock },
  { re: /could not serialize/i, label: DIAGNOSIS_LABELS.databaseLock },
  { re: /deadlock detected/i, label: DIAGNOSIS_LABELS.databaseLock },
  { re: /lock timeout/i, label: DIAGNOSIS_LABELS.databaseLock },
  { re: /relation .* does not exist/i, label: DIAGNOSIS_LABELS.databaseLock },
  { re: /violates .* constraint/i, label: DIAGNOSIS_LABELS.databaseLock },

  // Network
  { re: /\bETIMEDOUT\b/, label: DIAGNOSIS_LABELS.networkTimeout },
  { re: /\bECONNRESET\b/, label: DIAGNOSIS_LABELS.networkTimeout },
  { re: /\bENOTFOUND\b/, label: DIAGNOSIS_LABELS.networkTimeout },
  { re: /fetch failed/i, label: DIAGNOSIS_LABELS.networkTimeout },
  { re: /\btimeout\b/i, label: DIAGNOSIS_LABELS.networkTimeout },
  { re: /\bnetwork\b/i, label: DIAGNOSIS_LABELS.networkTimeout },

  // Process/runtime — permission vs. everything else
  { re: /permission denied/i, label: DIAGNOSIS_LABELS.permission },
  { re: /\bEACCES\b/, label: DIAGNOSIS_LABELS.permission },
  { re: /command not found/i, label: DIAGNOSIS_LABELS.commandFailed },
  { re: /exited with code \d+/i, label: DIAGNOSIS_LABELS.commandFailed },
  { re: /unhandled( error| exception| rejection)?/i, label: DIAGNOSIS_LABELS.commandFailed },
  { re: /stack trace/i, label: DIAGNOSIS_LABELS.commandFailed },
  { re: /\bTypeError\b/, label: DIAGNOSIS_LABELS.commandFailed },
  { re: /\bReferenceError\b/, label: DIAGNOSIS_LABELS.commandFailed },
];

export type Diagnosis = { diagnosis: string; matchedEvidence: string[]; diagnosisExplanation?: string };

/** Matches `text` against every pattern and returns every literal substring
 *  that matched, plus the label of the first match. Never invents a cause —
 *  no match means "Not identified yet" with an explicit explanation. */
export function diagnoseFromEvidence(text: string | null | undefined): Diagnosis {
  if (!text) {
    return { diagnosis: DIAGNOSIS_LABELS.notIdentified, matchedEvidence: ["None"], diagnosisExplanation: "The current log does not expose the underlying error." };
  }
  const matches: string[] = [];
  let label: DiagnosisLabel | null = null;
  for (const rule of DIAGNOSIS_PATTERNS) {
    const m = rule.re.exec(text);
    if (m) {
      matches.push(m[0]);
      if (!label) label = rule.label;
    }
  }
  if (!label) {
    return { diagnosis: DIAGNOSIS_LABELS.notIdentified, matchedEvidence: ["None"], diagnosisExplanation: "The current log does not expose the underlying error." };
  }
  return { diagnosis: label, matchedEvidence: matches };
}

const severityFromPill: Record<PillStatus, HealthSeverity> = {
  ok: "ok",
  attention: "attention",
  error: "error",
  unknown: "unknown",
  idle: "ok", // deliberately disabled is not a problem
};

// Display label per scheduler; "Email intake" is the product name, "Gmail"
// is surfaced separately as a provider subtext — never as the job's own
// name (Taiga #375). SchedulerEntry.name stays "gmail-intake" internally
// (matches the scheduler/log filenames) — only UI-visible copy changes.
// Labels/providers come from the single registry (lib/monitored-systems.ts).
const SOURCE_LABEL: Record<SchedulerEntry["name"], string> = {
  "gmail-intake": schedulerLabel("gmail-intake"),
  scan: schedulerLabel("scan"),
  rank: schedulerLabel("rank"),
  discovery: schedulerLabel("discovery"),
};

const SOURCE_PROVIDER: Partial<Record<SchedulerEntry["name"], string>> = {
  "gmail-intake": systemDefByScheduler("gmail-intake").provider,
};

type ClassRule = { diagnosis: DiagnosisLabel; title: (provider: string) => string; explanation: (provider: string) => string; renew: boolean };

const UNREACHED = (provider: string) => `The run could not complete a request to ${provider}. The stored authorization was not rejected, so no renewal is needed; the next run retries.`;

/**
 * Failure class (contract: src/gmail-failure.ts) -> diagnosis, title, explanation and whether
 * renewing the authorization is a remedy. The provider's name comes from the monitored-systems
 * registry, never from literals here: the connector behind "Email intake" can change.
 */
const CLASS_RULES: Record<FailureClass, ClassRule> = {
  auth_invalid_grant: { diagnosis: DIAGNOSIS_LABELS.emailAuth, title: () => "Email intake authentication failed", renew: true, explanation: () => "The provider rejected the stored refresh token (invalid_grant): it is expired or was revoked and must be renewed." },
  auth_missing_credentials: { diagnosis: DIAGNOSIS_LABELS.emailAuth, title: () => "Email intake authentication failed", renew: true, explanation: () => "No email token is stored in the SecretStore: the credential was never set up or was removed." },
  auth_malformed_credentials: { diagnosis: DIAGNOSIS_LABELS.emailAuth, title: () => "Email intake authentication failed", renew: true, explanation: () => "A token is stored but it is unreadable or incomplete (not valid JSON or a required field is missing): it must be re-created." },
  auth_other: { diagnosis: DIAGNOSIS_LABELS.emailAuth, title: () => "Email intake authentication failed", renew: true, explanation: (p) => `${p} rejected the stored authorization with an error other than invalid_grant (OAuth error, 401, or insufficient permission/scope).` },
  auth_invalid_client: { diagnosis: DIAGNOSIS_LABELS.clientRejected, title: () => "Email intake authentication failed", renew: false, explanation: (p) => `${p} rejected the OAuth client itself (invalid_client / unauthorized_client). Renewing the token will not help: the OAuth client id/secret must be corrected first.` },
  network: { diagnosis: DIAGNOSIS_LABELS.providerUnreachable, title: (p) => `Email intake could not reach ${p}`, renew: false, explanation: (p) => `The connection to ${p} was refused, reset or unreachable. ${UNREACHED(p)}` },
  network_dns: { diagnosis: DIAGNOSIS_LABELS.dnsFailure, title: (p) => `Email intake could not reach ${p}`, renew: false, explanation: (p) => `The name of the ${p} service could not be resolved (DNS). Check the resolver/network configuration; no renewal is needed.` },
  timeout: { diagnosis: DIAGNOSIS_LABELS.requestTimeout, title: (p) => `Email intake could not reach ${p}`, renew: false, explanation: (p) => `${p} did not answer within the allowed time, or the run exceeded its time limit and was terminated. ${UNREACHED(p)}` },
  provider_rate_limited: { diagnosis: DIAGNOSIS_LABELS.rateLimited, title: (p) => `${p} is limiting requests`, renew: false, explanation: (p) => `${p} answered with a rate limit or quota error. No renewal is needed; the next run retries.` },
  provider_unavailable: { diagnosis: DIAGNOSIS_LABELS.providerUnavailable, title: (p) => `${p} is unavailable`, renew: false, explanation: (p) => `${p} answered with a server error (5xx). No renewal is needed; the next run retries.` },
  provider_error: { diagnosis: DIAGNOSIS_LABELS.providerResponse, title: (p) => `${p} returned an unexpected response`, renew: false, explanation: (p) => `${p} answered with an error or with a payload that does not match its API contract. The run was not counted as successful.` },
  local_dependency: { diagnosis: DIAGNOSIS_LABELS.localDependency, title: () => "Email intake dependency unavailable", renew: false, explanation: () => "A local dependency of the run (SecretStore/master key, database, config or filesystem) failed. The failure detail names which one." },
  internal_error: { diagnosis: DIAGNOSIS_LABELS.internalError, title: () => "Email intake failed (internal error)", renew: false, explanation: () => "An unexpected exception happened inside the intake itself. The failure detail carries the message." },
  unknown: { diagnosis: DIAGNOSIS_LABELS.notIdentified, title: () => "Email intake failed", renew: false, explanation: () => "The run failed for a reason that was not classified (unmapped exit code or killed by a signal)." },
};

const emailProvider = (): string => SOURCE_PROVIDER["gmail-intake"] ?? "the email provider";

/**
 * Email intake diagnosis, derived ONLY from the structured failure class that
 * the scheduler recorded on the occurrence (ADR-0033: never from log/free
 * text). A missing class (old rows, or a failure that reported none) is the
 * generic "Not identified yet".
 */
function diagnoseEmailIntake(failureClass: FailureClass | null | undefined): Diagnosis & { title: string; renew: boolean } {
  const rule = failureClass ? CLASS_RULES[failureClass] : undefined;
  if (rule && failureClass !== "unknown") {
    const provider = emailProvider();
    return { diagnosis: rule.diagnosis, matchedEvidence: [`failureClass: ${failureClass}`], diagnosisExplanation: rule.explanation(provider), title: rule.title(provider), renew: rule.renew };
  }
  return {
    diagnosis: DIAGNOSIS_LABELS.notIdentified,
    matchedEvidence: ["None"],
    diagnosisExplanation: failureClass === "unknown" ? CLASS_RULES.unknown.explanation(emailProvider()) : "The latest run did not record a structured failure class.",
    title: "Email intake failed",
    renew: true, // legacy rows with no class: keep the pre-existing behaviour (renewal offered)
  };
}

/** Always reachable, also when renewing is not the remedy of the current problem or there is no problem. */
export const AUTHORIZE_GMAIL_ACTION: HealthAction = { label: "Authorize Gmail again", kind: "diagnostic", intent: "renew-email-access" };

function emailIntakeActions(renew: boolean): HealthAction[] {
  const renewAction: HealthAction = {
    label: "Renew email access",
    kind: "primary",
    intent: "renew-email-access",
  };
  const diagnostics: HealthAction[] = [
    { label: "Open Observability", kind: "diagnostic", href: "/observability#workers" },
  ];
  // Renewal is only presented as the fix when it is a remedy: never for connectivity, provider, dependency or internal failures.
  return [renew ? renewAction : AUTHORIZE_GMAIL_ACTION, ...diagnostics];
}

/** Reading works but the finished mail is not being moved in Gmail. */
function buildMailFilingIssue(entry: SchedulerEntry): HealthIssue | null {
  const { filing, credential } = entry;
  // An access renewed after the last result supersedes it.
  const current = filing && !(credential?.updatedAt && Date.parse(credential.updatedAt) > Date.parse(filing.at)) ? filing : null;
  const consent = credential?.permission === "read" || current?.state === "consent_needed";
  if (!consent && current?.state !== "failed") return null;
  return {
    id: "email-intake",
    source: "Email intake",
    provider: "Gmail",
    severity: "attention",
    title: consent ? "Authorize again to let SCOPE file e-mails" : "Emails are not being filed in Gmail",
    impact: `Emails are still being read, but finished ones are not moved to the "Scope" folder${consent ? " until you authorize again" : "; the next run tries again"}.`,
    evidence: current?.detail ?? "The stored access is read only.",
    lastRunAt: lastRunAt(entry),
    diagnosis: consent ? DIAGNOSIS_LABELS.emailAuth : DIAGNOSIS_LABELS.providerResponse,
    matchedEvidence: [`permission: ${credential?.permission ?? "unknown"}`, `filing: ${current?.state ?? "no current result"}`],
    diagnosisExplanation: consent ? "The stored access can read Gmail but not move emails. Authorize again and accept the new permission." : "The label change in Gmail did not complete.",
    anchor: "email-intake",
    logQuery: "component=email-intake",
    actions: emailIntakeActions(consent),
    runId: entry.occurrence?.latest?.runId ?? null,
    startedAt: entry.occurrence?.latest?.startedAt ?? null,
    finishedAt: entry.occurrence?.latest?.finishedAt ?? null,
  };
}

function buildEmailIntakeIssue(schedulers: ObservabilityResult<SchedulersData>, entry: SchedulerEntry): HealthIssue | null {
  const { status, detail } = schedulerPillStatus(schedulers, "gmail-intake");
  if (status === "idle") return null;
  if (status === "ok") return buildMailFilingIssue(entry);

  // Displayed evidence text only — the diagnosis never reads it.
  const excerpt = lastRunExcerpt(entry);
  const logQuery = "component=email-intake";

  // Task #517 (ADR-0029 freshness/trust rule): a logical diagnosis is only
  // rendered as CURRENT when the same evidence-freshness check Dashboard
  // uses (isFailureEvidenceFresh, dashboard-status.ts) confirms it — never
  // re-derived here, so Health and Dashboard can't drift on the same
  // condition. schedulerPillStatus() already degrades `status` to "unknown"
  // in the stale case; this gate additionally stops the stale diagnosis
  // TEXT (e.g. "Gmail authentication failed") from being shown as current.
  const trustedFailure = didLastRunFail(entry) && isFailureEvidenceFresh(entry);

  if (trustedFailure) {
    const { diagnosis, matchedEvidence, diagnosisExplanation, title, renew } = diagnoseEmailIntake(entry.occurrence?.latest?.failureClass);
    return {
      id: "email-intake",
      source: "Email intake",
      provider: "Gmail",
      // Derived from the same schedulerPillStatus() status Dashboard reads —
      // never a separately hardcoded severity — so the two pages can't drift
      // apart on the same condition.
      severity: severityFromPill[status],
      title,
      impact: "Email replies are not entering the pipeline.",
      evidence: excerpt ? `Last run failed: "${excerpt}"` : `Last run at ${lastRunAt(entry)} FAILED`,
      lastRunAt: lastRunAt(entry),
      diagnosis,
      matchedEvidence,
      diagnosisExplanation,
      anchor: "email-intake",
      logQuery,
      actions: emailIntakeActions(renew),
      runId: entry.occurrence?.latest?.runId ?? null,
      startedAt: entry.occurrence?.latest?.startedAt ?? null,
      finishedAt: entry.occurrence?.latest?.finishedAt ?? null,
    };
  }

  // Not a trusted current failure — either overdue/unknown/no-data, or a
  // failure record too old to trust as current (Task #517: no reliable
  // recent evidence the scheduler ran since, so this is an Observability
  // gap — possibly a missed occurrence — never repeated here as if it were
  // today's logical diagnosis).
  const awaiting = isAwaitingFirstRunSinceEnable(entry);
  // Story #43: access was renewed after the last (auth) failure — that failure is history, the next run decides.
  if (isAwaitingRunSinceRenewal(entry)) {
    return {
      id: "email-intake",
      source: "Email intake",
      provider: "Gmail",
      severity: severityFromPill[status],
      title: "Email access was renewed",
      impact: "Email access was renewed after the last failure. The next scheduled run will confirm that replies are entering the pipeline again.",
      evidence: detail,
      lastRunAt: lastRunAt(entry),
      diagnosis: DIAGNOSIS_LABELS.accessRenewed,
      matchedEvidence: [`failureClass: ${entry.occurrence?.latest?.failureClass}`, "credential renewed after the failed run"],
      diagnosisExplanation: "The failed run is kept below as history. It no longer describes the current state because the credential was replaced afterwards.",
      anchor: "email-intake",
      logQuery,
      actions: emailIntakeActions(false),
      runId: entry.occurrence?.latest?.runId ?? null,
      startedAt: entry.occurrence?.latest?.startedAt ?? null,
      finishedAt: entry.occurrence?.latest?.finishedAt ?? null,
    };
  }
  const staleFailure = !awaiting && didLastRunFail(entry) && !isFailureEvidenceFresh(entry);
  return {
    id: "email-intake",
    source: "Email intake",
    provider: "Gmail",
    severity: severityFromPill[status],
    title: awaiting ? "Email intake is waiting for its first run" : staleFailure ? "Email intake status unknown (stale evidence)" : status === "attention" ? "Email intake is overdue" : "Email intake status unavailable",
    impact: awaiting ? "Enabled recently; no run has started since, so the current status is not known yet. Earlier results no longer count." : staleFailure ? "A past failure was recorded, but there is no recent evidence the job has run since — current status cannot be confirmed." : "Email replies may not be entering the pipeline promptly.",
    evidence: detail,
    lastRunAt: lastRunAt(entry),
    diagnosis: awaiting ? DIAGNOSIS_LABELS.waitingFirstRun : DIAGNOSIS_LABELS.notIdentified,
    matchedEvidence: ["None"],
    diagnosisExplanation: awaiting ? "Results recorded before it was enabled are not evidence of the current state." : staleFailure ? "The last recorded failure is too old to trust as the current diagnosis; the underlying cause may or may not still apply." : "The current log does not expose the underlying error.",
    anchor: "email-intake",
    logQuery,
    actions: emailIntakeActions(true),
    runId: entry.occurrence?.latest?.runId ?? null,
    startedAt: entry.occurrence?.latest?.startedAt ?? null,
    finishedAt: entry.occurrence?.latest?.finishedAt ?? null,
  };
}

function buildGenericSchedulerIssue(schedulers: ObservabilityResult<SchedulersData>, entry: SchedulerEntry): HealthIssue | null {
  const { status, detail } = schedulerPillStatus(schedulers, entry.name);
  if (status === "ok" || status === "idle") return null;

  const label = SOURCE_LABEL[entry.name];
  // Task #517: same evidence-freshness gate as Email intake — a stale
  // failure record must not render as a current "run failed" diagnosis.
  const trustedFailure = didLastRunFail(entry) && isFailureEvidenceFresh(entry);
  const awaiting = isAwaitingFirstRunSinceEnable(entry);
  const staleFailure = !awaiting && didLastRunFail(entry) && !trustedFailure;
  const { diagnosis, matchedEvidence, diagnosisExplanation } = trustedFailure
    ? diagnoseFromEvidence(lastRunExcerpt(entry))
    : {
        diagnosis: awaiting ? DIAGNOSIS_LABELS.waitingFirstRun : DIAGNOSIS_LABELS.notIdentified,
        matchedEvidence: ["None"],
        diagnosisExplanation: awaiting
          ? "Results recorded before it was enabled are not evidence of the current state."
          : staleFailure
          ? "The last recorded failure is too old to trust as the current diagnosis; the underlying cause may or may not still apply."
          : "The current log does not expose the underlying error.",
      };
  return {
    id: entry.name,
    source: label,
    severity: severityFromPill[status],
    title: awaiting ? `${label} is waiting for its first run` : trustedFailure ? `${label} run failed` : staleFailure ? `${label} status unknown (stale evidence)` : status === "attention" ? `${label} is overdue` : `${label} status unavailable`,
    impact: awaiting ? `Enabled recently; no run has started since, so the current status is not known yet.` : staleFailure ? `A past ${label.toLowerCase()} failure was recorded, but there is no recent evidence it has run since — current status cannot be confirmed.` : `${label} may not be running on schedule.`,
    evidence: trustedFailure && lastRunExcerpt(entry) ? `The run log says: "${lastRunExcerpt(entry)}"` : detail,
    lastRunAt: lastRunAt(entry),
    diagnosis,
    matchedEvidence,
    diagnosisExplanation,
    anchor: entry.name,
    logQuery: `component=${schedulerLogComponent(entry.name)}`,
    actions: [
      { label: "Open Observability", kind: "diagnostic", href: "/observability#workers" },
    ],
  };
}

function buildUnreachableIssue(schedulers: ObservabilityResult<SchedulersData>): HealthIssue[] {
  if (schedulers.state === "ok") return [];
  const severity: HealthSeverity = schedulers.state === "error" ? "error" : "unknown";
  return [
    {
      id: "observability-api",
      source: "Observability API",
      severity,
      title: schedulers.state === "unreachable" ? "Observability API unreachable" : schedulers.state === "no_data" ? "Observability API has no data" : "Observability API error",
      impact: "Scheduler status cannot be verified — issues may exist without being detected.",
      evidence: schedulers.reason,
      lastRunAt: "unknown",
      diagnosis: DIAGNOSIS_LABELS.notIdentified,
      matchedEvidence: ["None"],
      diagnosisExplanation: "The current log does not expose the underlying error.",
      anchor: "observability-api",
      logQuery: null,
      actions: [{ label: "Open Observability", kind: "diagnostic", href: "/observability" }],
    },
  ];
}

/** Worst-first pick from a Health issue list — Critical wins over Attention
 *  wins over Unknown — for Dashboard's promoted Health card. Dashboard never
 *  computes its own severity/diagnosis; it always reads this. */
export function worstHealthIssue(issues: HealthIssue[]): HealthIssue | null {
  return (
    issues.find((i) => i.severity === "error") ??
    issues.find((i) => i.severity === "attention") ??
    issues.find((i) => i.severity === "unknown") ??
    null
  );
}

/** Builds the full issue list from the same data Dashboard already fetches. */
export function buildHealthIssues(schedulers: ObservabilityResult<SchedulersData> | null): HealthIssue[] {
  if (schedulers === null) return [];
  if (schedulers.state !== "ok") return buildUnreachableIssue(schedulers);

  const entries = schedulers.data.schedulers ?? [];
  const issues: HealthIssue[] = [];
  for (const entry of entries) {
    const issue = entry.name === "gmail-intake" ? buildEmailIntakeIssue(schedulers, entry) : buildGenericSchedulerIssue(schedulers, entry);
    if (issue) issues.push(issue);
  }
  return issues;
}

// --- Monitored systems (Taiga #368/#369) ---------------------------------
// Unlike buildHealthIssues (which only returns systems that have a problem),
// this always returns all 5 monitored systems, healthy ones included, so the
// Health page never looks empty just because nothing is currently broken.

export type MonitoredSystem = {
  id: string;
  name: string;
  provider?: string;
  severity: HealthSeverity;
  lastRunAt: string; // ISO or "unknown"
  nextRun: string; // already-human label (schedule-model's nextRunLabel), or "Unknown"/"Observed only"
  impact: string;
  evidence: string;
  anchor: string;
  issue: HealthIssue | null; // present only when this system currently has a problem
  disabled?: boolean; // scheduler turned off by configuration: not monitored, so neither Healthy nor a problem
  running?: { startedAt: string | null; runId: string | null } | null; // real backend-confirmed run in progress (Taiga #400/#401), never inferred here
};

export type RankRunsSummary = { total: number; lastRunAt: string | null; lastCheckedAt?: string | null };

function healthySystem(id: string, name: string, lastRunAt: string, nextRun: string, evidence: string, anchor: string, provider?: string): MonitoredSystem {
  return { id, name, provider, severity: "ok", lastRunAt, nextRun, impact: "No action needed.", evidence, anchor, issue: null };
}

export function buildMonitoredSystems(
  schedulers: ObservabilityResult<SchedulersData> | null,
  rankRuns: ObservabilityResult<unknown> | null,
): MonitoredSystem[] {
  const issues = buildHealthIssues(schedulers);
  const issueFor = (id: string) => issues.find((i) => i.id === id) ?? null;

  const names = MONITORED_SYSTEM_DEFS.filter((d) => d.schedulerName !== null) as (typeof MONITORED_SYSTEM_DEFS[number] & { schedulerName: SchedulerEntry["name"] })[];

  const systems: MonitoredSystem[] = names.map(({ schedulerName, id, label, provider }) => {
    const issue = issueFor(id);
    const entry = schedulers?.state === "ok" ? schedulers.data.schedulers?.find((s) => s.name === schedulerName) : undefined;
    const nextRun = entry ? nextRunLabel(entry.configured, lastRunAt(entry)) : "Unknown";
    // Real, backend-confirmed run in progress, sourced from `occurrence`
    // (Task #31 closing addendum) — never inferred here from the clock,
    // only from the scheduler's own write.
    const running =
      entry?.occurrence?.evidenceState === "ok" && entry.occurrence.latest?.status === "running"
        ? { startedAt: entry.occurrence.latest.startedAt, runId: entry.occurrence.latest.runId }
        : null;
    if (issue) {
      // A run is currently in progress on top of a prior issue: surface both
      // rather than letting a stale Failed hide that recovery is underway.
      const evidence = running ? `Running now; previous run failed. ${issue.evidence}` : issue.evidence;
      return { id, name: label, provider, severity: issue.severity, lastRunAt: issue.lastRunAt, nextRun, impact: issue.impact, evidence, anchor: id, issue, running };
    }
    if (!entry) {
      return { id, name: label, provider, severity: "unknown", lastRunAt: "unknown", nextRun: "Unknown", impact: "Status unavailable.", evidence: "No scheduler entry reported.", anchor: id, issue: null, running };
    }
    if (entry.configured.enabled === false) {
      return { id, name: label, provider, severity: "ok", disabled: true, lastRunAt: "unknown", nextRun, impact: "Disabled by configuration.", evidence: "Scheduler is disabled in the operational schedule settings.", anchor: id, issue: null, running };
    }
    return { ...healthySystem(id, label, lastRunAt(entry), nextRun, lastRunExcerpt(entry) ? `Last run OK: "${lastRunExcerpt(entry)}"` : "Last run OK.", id, provider), running };
  });

  // Database update — not scheduler-backed; derived from the same rank-runs
  // signal Dashboard uses. Observed-only: SCOPE has no "next expected write"
  // concept for the database itself.
  const rankData = rankRuns?.state === "ok" ? (rankRuns.data as RankRunsSummary) : null;
  // Freshness of the current ranking (posting_matches.scored_at), NOT the growth of the scoring_runs history,
  // which now only gets a row when a result changes. Older APIs without lastCheckedAt fall back to lastRunAt.
  const dbLastRun = rankData?.lastCheckedAt ?? rankData?.lastRunAt ?? "unknown";
  systems.push(
    dbLastRun !== "unknown"
      ? healthySystem("database", systemDefById("database").label, dbLastRun, "Observed only", "Latest ranking check observed in posting_matches (current matches).", "database")
      : { id: "database", name: systemDefById("database").label, severity: "unknown", lastRunAt: "unknown", nextRun: "Observed only", impact: "No recent write observed.", evidence: "posting_matches has no recent row.", anchor: "database", issue: null },
  );

  return systems;
}

export type HealthCounts = { critical: number; attention: number; unknown: number; healthy: number; disabled: number };

// Accepts anything with a `.severity` — HealthIssue[] (problems only, never
// includes healthy rows) or MonitoredSystem[] (always all 5 monitored
// systems, healthy ones included). Taiga #520: the hero must be counted
// from the comprehensive list (MonitoredSystem), never the issues-only one,
// or a "loading" moment (schedulers still null) silently reads as healthy
// while the per-system cards next to it already say Unknown.
export function countBySeverity(entries: { severity: HealthSeverity; disabled?: boolean }[]): HealthCounts {
  return {
    critical: entries.filter((i) => i.severity === "error").length,
    attention: entries.filter((i) => i.severity === "attention").length,
    unknown: entries.filter((i) => i.severity === "unknown").length,
    healthy: entries.filter((i) => i.severity === "ok" && !i.disabled).length,
    disabled: entries.filter((i) => i.disabled).length,
  };
}

// Critical > Attention > Unknown > Healthy — same precedence as
// lib/status-canon.ts's worstSeverity (the single source this function keys off of),
// re-expressed over
// HealthCounts rather than a raw status list since Health already computes
// counts for its pill row. Unknown is its own state (Taiga #520): it must
// never read as "attention" (a known, named problem) nor be silently
// absorbed into "clear".
export type HealthState = "clear" | "attention" | "unknown" | "issues";

export function overallHealthState(counts: HealthCounts): HealthState {
  if (counts.critical > 0) return "issues";
  if (counts.attention > 0) return "attention";
  if (counts.unknown > 0) return "unknown";
  return "clear";
}

export const HEALTH_HERO_COPY: Record<HealthState, { title: string; subtitle: string }> = {
  clear: { title: "SCOPE health is clear", subtitle: "Actionable problems detected from scheduler runs, logs, and runtime status." },
  attention: { title: "SCOPE needs attention", subtitle: "Actionable problems detected from scheduler runs, logs, and runtime status." },
  unknown: { title: "SCOPE status unknown", subtitle: "Actionable problems detected from scheduler runs, logs, and runtime status." },
  issues: { title: "SCOPE has issues to fix", subtitle: "Actionable problems detected from scheduler runs, logs, and runtime status." },
};

export type SystemsOverview = { counts: HealthCounts; state: HealthState; title: string; tone: "ok" | "attention" | "unknown" | "error" };

export type HealthUnit = { id: string; name: string; severity: HealthSeverity; disabled?: boolean; reason: string };

/** Every card Health shows, once each. A pipeline job is the same thing as its monitored system, so only the stages, the stores and
 *  the infrastructure are added to the systems. */
export function healthUnits(
  systems: Pick<MonitoredSystem, "id" | "name" | "severity" | "disabled" | "evidence">[],
  components: { id: string; name: string; status: PillStatus; reason: string; schedulerKey?: string | null }[],
): HealthUnit[] {
  return [
    ...systems.map((s) => ({ id: s.id, name: s.name, severity: s.severity, disabled: s.disabled, reason: s.evidence })),
    ...components.filter((c) => !c.schedulerKey).map((c) => ({
      id: c.id, name: c.name, severity: c.status === "idle" ? ("ok" as const) : c.status, disabled: c.status === "idle", reason: c.reason,
    })),
  ];
}

/** Overall verdict of the health units - the ONE derivation behind the Health
 *  hero and counters, the Dashboard headline/next action and the sidebar badge. */
export function systemsOverview(systems: { severity: HealthSeverity; disabled?: boolean }[]): SystemsOverview {
  const counts = countBySeverity(systems);
  const state = overallHealthState(counts);
  const tone = state === "issues" ? "error" : state === "attention" ? "attention" : state === "unknown" ? "unknown" : "ok";
  return { counts, state, title: HEALTH_HERO_COPY[state].title.replace(/^SCOPE\s+/, ""), tone };
}

/** Sidebar badge: red wins on any critical unit, amber if only attention, no badge otherwise (unknown/idle don't badge -
 *  "no data yet" shouldn't alarm). */
export function badgeCount({ critical, attention }: HealthCounts): { count: number; color: "red" | "amber" } | null {
  if (critical > 0) return { count: critical + attention, color: "red" };
  return attention > 0 ? { count: attention, color: "amber" } : null;
}

/** Raw status word for a monitored system - the single input every surface
 *  feeds to StatusBadge / presentationFor (a disabled system is "idle"). */
export function rawStatusOf(system: Pick<MonitoredSystem, "severity" | "disabled">): PillStatus {
  return system.disabled ? "idle" : system.severity;
}
