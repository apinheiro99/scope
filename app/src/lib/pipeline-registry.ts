// The ONE backend registry of the pipeline (Taiga SCOPE Story #189 / Epic #186).
//
// Two things live here and nowhere else:
//   1. STAGES + ARROWS: the approved architecture and the contract of every
//      hand-off between stages. docs/PIPELINE_STAGE_CONTRACTS.md is GENERATED
//      from this data (scripts/gen-pipeline-contract-doc.ts); a test fails when
//      the doc drifts. The component names are immutable (Epic #186).
//   2. JOBS + PERSISTED_KEYS: every scheduler job and every place its key is
//      persisted or spelled (DB rows, systemd unit, log file, API name, web
//      registry). Renaming a job later means editing this file plus ONE
//      controlled migration; PERSISTED_KEYS is the checklist for it.
//
// No behavior lives here: this module is data and pure lookups. It does not
// rename anything - every key below is the key already persisted today.

export const PIPELINE_CONTRACT_VERSION = "1.4.0";

export type StageId =
  | "email-intake"
  | "ats-source-scan"
  | "unified-intake-queue"
  | "opportunity-extraction"
  | "posting-enrichment"
  | "canonical-postings"
  | "opportunity-ranking"
  | "ats-source-discovery";

export type StageDef = {
  id: StageId;
  /** Approved component name (Epic #186). Immutable. */
  name: string;
  role: string;
  /** What exists in the code today (AS-IS), so the contract reads against reality. */
  asIs: string;
};

export const STAGES: readonly StageDef[] = [
  { id: "email-intake", name: "Email Intake", role: "Reads Gmail and delivers intake envelopes.", asIs: "src/gmail-intake.ts reads Gmail, decodes each message and enqueues one envelope per message (Story #191); extraction runs behind the queue." },
  { id: "ats-source-scan", name: "ATS Source Scan", role: "Queries known sources and delivers intake envelopes.", asIs: "scan.ts (portals.yml + sources) fetches each source and enqueues one envelope per source per run (Story #192); the legacy filters then run behind the queue. scan-ats-full.ts is a separate vacancy sweep (Explorer / manual, not scheduled since Story #196): it fetches, filters, dedups and persists inline (appendToPipeline) and creates no sources." },
  { id: "unified-intake-queue", name: "Unified Intake Queue", role: "Contract plus persistent storage (a NEW clean table) between collectors and extraction.", asIs: "Table intake_items and src/intake-queue-store.ts exist (Story #190); Email Intake writes to it (Story #191) and Opportunity Extraction claims its email items; ATS Source Scan writes to it (Story #192) and Opportunity Extraction claims its own run's ats items (Story #193, Issue #242). The pending/processed/expired lifecycle is postings.queue_state and the dedup guard is Posting Enrichment over posting_sources (Story #254 retired the legacy pool)." },
  { id: "opportunity-extraction", name: "Opportunity Extraction", role: "Selects adapters and turns one payload into zero or N opportunities.", asIs: "Adapter dispatch in src/opportunity-extraction.ts selects by source kind and then provider/sender and emits zero or N opportunities with per-link position and per-field reliability. Email adapters include gmail-generic and the tested MyJobHelper digest adapter (enabled by canonical Gmail-intake config); ATS envelopes wrap output from the versioned provider layer under providers/. Posting Enrichment is the canonical downstream identity/dedup sink." },
  { id: "posting-enrichment", name: "Posting Enrichment", role: "Resolves links, completes data, reconciles identity and strong dedup.", asIs: "src/posting-enrichment.ts (Story #194): link resolution (src/link-resolution.ts), one canonicalizer (src/posting-identity.ts) and one transactional identity decision (created | merged | duplicate | ambiguous | blocked | unresolved); replaces the Gmail appendPending and the scan appendToPipeline sinks. Tracker src/postings/url-key.mjs and the ranking key stay outside (Issue #243)." },
  { id: "canonical-postings", name: "Canonical Postings", role: "The persistent structured model: postings, posting_sources, posting_snapshots, posting_facts.", asIs: "Exists (ADR-0013); best-aligned block." },
  { id: "opportunity-ranking", name: "Opportunity Ranking", role: "Scores postings and serves them through API/UI.", asIs: "src/opportunity-ranking.ts matches every eligible posting that has facts text with the active resume and stores the percentage in posting_matches; GET /ranking serves the read model; postings are served by the S02 read API." },
  { id: "ats-source-discovery", name: "ATS Source Discovery", role: "Runs independently: Canonical Postings signals feed it; newly enabled sources feed ATS Source Scan. Never blocks the funnel.", asIs: "Implemented (Story #196): src/ats-source-discovery.ts reads Canonical Postings signals (and operator-invoked seeds), records candidate boards in sources as proposed with provenance, and keeps its own persisted runs (discovery_runs). The scheduler 'discovery' runs it; promotion to enabled is an explicit command. discover-ats.ts stays the manual name resolver." },
] as const;

/** The status vocabulary every stage uses for a unit of work it owns (Epic #186 invariant 4). */
export const STAGE_STATUSES = ["pending", "running", "success", "partial", "failed", "retry"] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];

/** The seven facets each arrow must define (Story #189 / Task #205). */
export const CONTRACT_FACETS = ["envelope", "identity", "payload", "status", "handoff", "errors", "idempotency"] as const;
export type ContractFacet = (typeof CONTRACT_FACETS)[number];

export type ArrowDef = {
  id: string;
  from: StageId;
  to: StageId;
  /** Contract facets (target contract, v1). */
  contract: Record<ContractFacet, string>;
  /** Where the contract is implemented (or "not implemented") and by which Story. */
  implementedBy: string;
};

const COLLECTOR_ENVELOPE =
  "source_kind ('email' | 'ats') and collector name+version, collected_at, optional origin_timestamp; provider_hint (ATS provider id or sender domain/label) kept for adapter selection. Provenance is never dropped or hidden.";
const COLLECTOR_ERRORS =
  "Collector failures stay in the collector (scheduler_occurrences.failure_class). A rejected enqueue is a failed delivery: the collector must not mark its own checkpoint (e.g. a Gmail message id) as processed.";

export const ARROWS: readonly ArrowDef[] = [
  {
    id: "A1",
    from: "email-intake",
    to: "unified-intake-queue",
    contract: {
      envelope: COLLECTOR_ENVELOPE,
      identity: "origin_ref = Gmail message_id (+ link index when one message yields several items). Unique on (source_kind, origin_ref).",
      payload: "Message body/links by value or payload_ref + content_type + payload_hash. Large bodies by reference to a snapshot row, never duplicated. Collector company/title are hints flagged unverified, never verbatim facts.",
      status: "Enqueue creates the item as 'pending'. The collector never writes a later status.",
      handoff: "One transaction commits every item of a message; only then is the message id added to the processed set (delivery confirmation).",
      errors: COLLECTOR_ERRORS,
      idempotency: "Re-collection of the same (source_kind, origin_ref) is a no-op that returns the existing item.",
    },
    implementedBy: "Queue table and store implemented (Story #190, migration v21); Email Intake enqueues one envelope per Gmail message and checkpoints it only after the queue confirmed the commit (Story #191).",
  },
  {
    id: "A2",
    from: "ats-source-scan",
    to: "unified-intake-queue",
    contract: {
      envelope: COLLECTOR_ENVELOPE,
      identity: "origin_ref = (provider, source_job_id) or canonical_url when the provider has no job id. Unique on (source_kind, origin_ref).",
      payload: "Raw provider payload (offer JSON) by value or payload_ref + content_type + payload_hash. Whether the 76 providers keep fetch+parse whole is an open PO/Story #193 decision; the envelope is identical either way.",
      status: "Enqueue creates the item as 'pending'. The collector never writes a later status.",
      handoff: "One transaction per fetched batch commits its items; scan checkpoints (source last_scan_at, scan_runs) advance only after the commit.",
      errors: COLLECTOR_ERRORS,
      idempotency: "Same key rule as A1: re-scanning an unchanged offer enqueues nothing new.",
    },
    implementedBy: "Queue table and store implemented (Story #190); ATS Source Scan enqueues one envelope per scanned source per run (Story #192).",
  },
  {
    id: "A3",
    from: "unified-intake-queue",
    to: "opportunity-extraction",
    contract: {
      envelope: "The queue row itself: intake_id, source_kind, provider_hint, collector, collected_at, attempts, next_attempt_at.",
      identity: "intake_id. Extraction never needs the collector's code or raw source (Gmail, ATS) again.",
      payload: "payload or payload_ref + content_type + payload_hash. Payload is retained until every downstream stage confirms (Epic #186 invariant 5), then for the bootstrap-owned intake_payload_retention_days (PO decision, 30 days, Story #197); afterwards only the key and payload_hash remain.",
      status: "Extraction claims 'pending' or 'retry' items -> 'running' -> 'success' | 'partial' | 'failed' | 'retry'.",
      handoff: "Extraction commits its opportunities and the item's new status in ONE transaction; the claim carries a lease so a crash returns the item to 'retry'.",
      errors: "Each error carries {class, retryable, message, stage}. Transient (network, lock) -> 'retry' with backoff and attempts+1; permanent -> 'failed' with the reason kept on the row.",
      idempotency: "Opportunities are unique on (intake_id, ordinal). Re-extracting an item replaces its opportunities atomically, never appends.",
    },
    implementedBy: "Queue table, claim with lease and guarded completion implemented (Story #190); Opportunity Extraction (Story #193) consumes both kinds through the adapter registry; the ATS consumer is run-scoped and closes envelopes stranded by another run as failed (Issue #242).",
  },
  {
    id: "A4",
    from: "opportunity-extraction",
    to: "posting-enrichment",
    contract: {
      envelope: "intake_id + ordinal, adapter id + version, source_kind, provider_hint.",
      identity: "(intake_id, ordinal). Natural identity (source_job_id, resolved URL) is Enrichment's job, not Extraction's.",
      payload: "Per opportunity: raw extracted url (unresolved), title, company, location, description?, source_job_id?, posted_at?, with per-field confidence/extraction_method (posting_facts vocabulary).",
      status: "extraction_status ok | partial | unrecognized, mapped to item status success | partial | success-with-zero-opportunities (an unrecognized message is not retried forever; Health shows it).",
      handoff: "Enrichment reads opportunities committed by Extraction; a digest yields N opportunities from one intake item (the structural fix for Issues #179/#180, not applied here).",
      errors: "A bad opportunity does not fail its siblings: it is marked partial with the reason; the item completes.",
      idempotency: "Unique (intake_id, ordinal) + adapter version, so a newer adapter can re-extract the same item deterministically.",
    },
    implementedBy: "Output contract implemented in memory (Story #193): per-link position (intakeId + linkIndex) and per-field reliability. The persisted (intake_id, ordinal) form is not stored yet: opportunities are consumed by the legacy sinks until Posting Enrichment (Story #194).",
  },
  {
    id: "A5",
    from: "posting-enrichment",
    to: "canonical-postings",
    contract: {
      envelope: "The opportunity's provenance (source_kind, provider, collector) is copied onto posting_sources; nothing is hidden by merging.",
      identity: "posting_id decision recorded as an event: created | merged | duplicate | ambiguous | blocked | unresolved. Strong dedup only (canonical URL, provider job id); never title or company; a blocked link (401/403/429, login wall, captcha) never proves identity; 'ambiguous' is representable and is never guessed (Epic #186, ADR-0047).",
      payload: "posting_sources row (provider, source_job_id/namespace, resolved canonical_url, first/last seen), snapshot ref, facts.",
      status: "Opportunity enriched = rows committed; the intake item becomes 'success' only when every opportunity of it is enriched.",
      handoff: "Rows and the dedup outcome commit in ONE transaction with the item/opportunity status.",
      errors: "Unresolved link -> rejected, event only; blocked link (403/429/login wall/captcha) -> kept as a blocked stub and the item goes to posting-owned 'retry' (link_blocked) with its own next-at; no provider-wide timing hold is created; the stub is upgraded in place when it resolves; ambiguous -> item 'partial' (identity_ambiguous).",
      idempotency: "Unique source identity (provider, id_namespace, source_job_id) / canonical_url once verified (Story #194); re-running adds 0 rows.",
    },
    implementedBy: "Implemented (Story #194, migration v22): src/posting-enrichment.ts, src/link-resolution.ts, src/posting-identity.ts; both collectors reach the same decision; posting_sources carries intake_id/link_index.",
  },
  {
    id: "A6",
    from: "canonical-postings",
    to: "opportunity-ranking",
    contract: {
      envelope: "Postings with latest facts, liveness and application status; provenance available through posting_sources.",
      identity: "posting_id x resume version.",
      payload: "Read-only: ranking reads Canonical Postings, it does not copy them.",
      status: "A scoring run is a unit of work with the stage status vocabulary; the served result is the stored match with the active resume (one row per posting x resume version).",
      handoff: "Pool membership comes from persistent posting attributes (a posting with facts text; liveness and application status only deprioritise), not from the queue lifecycle (postings.queue_state).",
      errors: "A posting with too few recognised requirements is stored as not_enough_data, without a percentage; a run without an active resume fails.",
      idempotency: "A run computes only matches that are missing or were computed with another algorithm version or older posting facts; running it again writes nothing.",
    },
    implementedBy: "Implemented (migration 82): src/opportunity-ranking.ts, src/resume-match/, src/ranking-policy.ts, src/lib/read/ranking.ts, GET /ranking. posting_scores and scoring_runs keep the former 0-5 scores as closed history.",
  },
  {
    id: "A7",
    from: "canonical-postings",
    to: "ats-source-discovery",
    contract: {
      envelope: "Signals only: posting_sources URLs observed in Canonical Postings, resolved to a provider and board endpoint by the shared provider detect(). Seeds (yc, a16z) are operator-invoked and enter only as probe-confirmed boards.",
      identity: "Source identity in the sources registry (company + provider + board endpoint).",
      payload: "Read-only signal reader; no payload is moved.",
      status: "Discovery has its own scheduler occurrence and its own persisted run (discovery_runs: running | success | partial | failed); it never appears in the funnel's item statuses.",
      handoff: "None blocking: discovery reads whatever is committed and never holds a lock the funnel needs.",
      errors: "A discovery failure never stops intake, extraction, enrichment or ranking.",
      idempotency: "Proposing on the source identity; a repeated signal updates last_seen_at, creates nothing and never changes the status or the provenance of an existing row.",
    },
    implementedBy: "Implemented (Story #196, migration v24): src/ats-source-discovery.ts + src/source-discovery-store.ts; GET /sources and GET /sources/candidates show the result.",
  },
  {
    id: "A8",
    from: "ats-source-discovery",
    to: "ats-source-scan",
    contract: {
      envelope: "A source row with discovery_method, discovery_signal/discovery_evidence (provenance) and, once a live probe succeeded, confirmed_at/confirmation_evidence.",
      identity: "The sources row. Promotion proposed -> enabled is explicit; nothing silently enables a source.",
      payload: "The source registry is the single list of what to scan (portals.yml tracked_companies is absorbed later).",
      status: "sources.registry_status: proposed | enabled | unsupported | disabled. Promotion rule: proposed + known provider + endpoint + live confirmation -> enabled, by the explicit command only (never the scheduler). A found URL is never confirmation; unknown or unconfirmed sources are refused with a reason.",
      handoff: "ATS Source Scan reads registry_status = 'enabled' at the start of its run.",
      errors: "A source that fails scans is recorded in sources.scan_status / source_health_events and does not affect other sources.",
      idempotency: "Enabling an already-enabled source is a no-op.",
    },
    implementedBy: "Implemented (Story #196, migration v24): promoteSource in src/source-discovery-store.ts (CLI: node src/ats-source-discovery.ts promote <id>); scan.ts reads registry_status = 'enabled'. Absorbing portals.yml tracked_companies is still later.",
  },
] as const;

// --- Scheduler jobs --------------------------------------------------------

export type JobKey = "gmail-intake" | "scan" | "rank" | "discovery";

export type JobDef = {
  /** Persisted key: scheduler_jobs.job_key, scheduler_occurrences.job_key, the API name /schedulers/:name. */
  key: JobKey;
  /** Name lib/runtime-settings-store.ts uses for this job (field prefix, setSchedulerJobSchedule param). */
  settingsName: "intake" | "scan" | "rank" | "discovery";
  /** Stage whose work the job runs TODAY (AS-IS). */
  currentStage: StageId;
  /** Stage the job belongs to in the target architecture. A rename is a later Story. */
  targetStage: StageId;
  /** Label the UI shows today (src/lib/operational/monitored-systems.ts mirrors it; a test guards the mirror). */
  uiLabel: string;
  /** Monitored-system id in the web registry (also the /health?issue= anchor). */
  systemId: string;
  /** Scheduler entrypoint under app/. */
  schedulerFile: string;
  /** Logger component of the scheduler (logs/<component>-YYYY-MM-DD.jsonl). */
  component: string;
  /** Day-file pattern of the scheduler log (the Health log viewer reads it as the structured component above). */
  logFile: string;
  /** systemd --user unit. */
  unit: string;
  /** Script that installs the unit. */
  setupScript: string;
  /** The file the scheduler spawns each tick. */
  spawns: string;
};

export const JOBS: readonly JobDef[] = [
  { key: "gmail-intake", settingsName: "intake", currentStage: "email-intake", targetStage: "email-intake", uiLabel: "Email intake", systemId: "email-intake", schedulerFile: "src/gmail-intake-scheduler.ts", component: "gmail-intake-scheduler", logFile: "gmail-intake-scheduler-YYYY-MM-DD.jsonl", unit: "scope-gmail-intake.service", setupScript: "scripts/setup-gmail-scheduler.mjs", spawns: "src/gmail-intake.ts" },
  { key: "scan", settingsName: "scan", currentStage: "ats-source-scan", targetStage: "ats-source-scan", uiLabel: "ATS Source Scan", systemId: "scan", schedulerFile: "src/scan-scheduler.ts", component: "scan-scheduler", logFile: "scan-scheduler-YYYY-MM-DD.jsonl", unit: "scope-scan.service", setupScript: "scripts/setup-scan-scheduler.mjs", spawns: "src/scan/legacy-scan.ts" },
  { key: "rank", settingsName: "rank", currentStage: "opportunity-ranking", targetStage: "opportunity-ranking", uiLabel: "Opportunity Ranking", systemId: "rank", schedulerFile: "src/rank-scheduler.ts", component: "rank-scheduler", logFile: "rank-scheduler-YYYY-MM-DD.jsonl", unit: "scope-rank.service", setupScript: "scripts/setup-rank-scheduler.mjs", spawns: "src/opportunity-ranking.ts" },
  // 'discovery' runs ATS Source Discovery since Story #196 (it used to spawn the scan-ats-full.ts vacancy sweep).
  { key: "discovery", settingsName: "discovery", currentStage: "ats-source-discovery", targetStage: "ats-source-discovery", uiLabel: "ATS Source Discovery", systemId: "discovery", schedulerFile: "src/discovery-scheduler.ts", component: "discovery-scheduler", logFile: "discovery-scheduler-YYYY-MM-DD.jsonl", unit: "scope-discovery.service", setupScript: "scripts/setup-discovery-scheduler.mjs", spawns: "src/ats-source-discovery.ts" },
] as const;

export const JOB_KEYS: readonly JobKey[] = JOBS.map((j) => j.key);

export function jobDef(key: JobKey): JobDef {
  const def = JOBS.find((j) => j.key === key);
  if (!def) throw new Error(`unknown scheduler job '${key}'`);
  return def;
}

export function isJobKey(value: string): value is JobKey {
  return JOBS.some((j) => j.key === value);
}

/** Services that are not scheduler jobs but are part of the supervised set. */
export const SERVICE_UNITS = ["scope-web.service", "scope-observability-api.service"] as const;

// --- Persisted-key checklist -----------------------------------------------

export type PersistedKey = {
  /** Where the key is stored or spelled. */
  where: string;
  /** The key(s) as they exist today. */
  keys: readonly string[];
  /** How a rename must be done. */
  renamePolicy: string;
};

const JOB_KEY_LIST = JOBS.map((j) => j.key);

/**
 * Every place a job key (or a key derived from it) is persisted. Nothing here
 * is renamed by Story #189; the map is the checklist a future rename must
 * cover with ONE controlled migration that switches every reader and writer together (no alias or read-compat window).
 */
export const PERSISTED_KEYS: readonly PersistedKey[] = [
  { where: "scheduler_jobs.job_key (seeded by migration v15)", keys: JOB_KEY_LIST, renamePolicy: "Migration renames rows in place; schedulers and API switch in the same release." },
  { where: "scheduler_occurrences.job_key (UNIQUE with scheduled_for; 14-day retention)", keys: JOB_KEY_LIST, renamePolicy: "Same migration as scheduler_jobs; the UNIQUE claim must never see both spellings." },
  { where: "runtime_settings (Gmail-only knobs, retention settings, namespaced keys)", keys: ["email_lookback_days", "gmail_intake.last_run_iso", "gmail_intake.filing_status", "concurrency", "scheduler_occurrences_retention_days", "intake_payload_retention_days", "tracker.header_line", "tracker.md_sha256"], renamePolicy: "Only the gmail_intake.* keys follow an Email Intake rename; they are read by Gmail code and Health, so rename with read-compat." },
  { where: "API route /schedulers/:name and openapi.json (SchedulerName)", keys: JOB_KEY_LIST, renamePolicy: "Rename the route and every caller (web, API, openapi) in the same change; the old name is not accepted." },
  { where: "production services (`deploy/prod/compose.yaml`)", keys: JOBS.map((j) => j.key), renamePolicy: "Rename the service, its container and its log service name (`scope-<key>.service`) in the same release." },
  { where: "scheduler log files and logger components", keys: JOBS.map((j) => j.logFile), renamePolicy: "Health log viewer reads the component day files; the legacy .log names are gone (Taiga Story #325)." },
  { where: "web monitored-systems registry ids (/health?issue= anchors)", keys: JOBS.map((j) => j.systemId), renamePolicy: "Rename the id and every /health?issue= link in the same change; no redirect from the old id." },
] as const;
