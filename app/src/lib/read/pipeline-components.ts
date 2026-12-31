// lib/read/pipeline-components.ts - the operational view of the eight canonical
// pipeline components (Taiga Story #198 / Epic #186, PO criterion 2). One pure
// read model: every fact comes from the DB tables the stages already own, never
// from a log (ADR-0033). Read-only.
//
// Kinds:
//   job   - a scheduled, independently executable component (Email Intake, ATS
//           Source Scan, Opportunity Ranking, ATS Source Discovery): shows the
//           desired state and may be enabled/disabled (PATCH /schedulers/:name).
//   stage - runs inside a collector run (Opportunity Extraction, Posting
//           Enrichment): no scheduler of its own, so it has nothing to enable.
//   store - persistent storage (Unified Intake Queue, Canonical Postings):
//           health and metrics only, never an enable/disable control.
// The scheduler heartbeat is Infrastructure, reported separately - not a stage.
import { STAGES, jobDef, JOB_KEYS, type JobKey, type StageId } from "../pipeline-registry.ts";
import { getRuntimeSettingsAsync } from "../../../lib/runtime-settings-store.ts";
import { getLatestOccurrenceAsync, type OccurrenceRow } from "./scheduler-occurrences.ts";
import type { DbDriver } from "../../db/driver.ts";
import { systemTimestamp } from "../../system-time.ts";
import { humanizeTimestamp } from "../operational/format-time.ts";
import { ELIGIBLE_SQL } from "../../onboarding-eligibility-store.ts";
import { ACTIVE_RESUME_VERSION_SQL } from "../../resume-match/resume-store.ts";

/** Same five words the web's status-canon maps to its presentation. "idle" = disabled by configuration. */
export type ComponentStatus = "ok" | "attention" | "error" | "unknown" | "idle";
export type ComponentKind = "job" | "stage" | "store";

export type ComponentMetric = { key: string; label: string; value: number | string | null };

export type ComponentFix = { id: "disable-dead-sources"; label: string };

export type PipelineComponent = {
  /** A pipeline stage, or the Rate Limit capability (Story #495), which is a job of its own in Health. */
  id: StageId | "rate-limit";
  name: string;
  kind: ComponentKind;
  /** The scheduler job key behind a job component; null otherwise. */
  schedulerKey: JobKey | null;
  /** Desired state; only jobs have one (null = not applicable, so no control). */
  enabled: boolean | null;
  /** True only for kind === "job": the UI shows the enable/disable control iff this is true. */
  status: ComponentStatus;
  /** One plain sentence: why the status is what it is. */
  reason: string;
  lastActivityAt: string | null;
  metrics: ComponentMetric[];
  /** Where there is an error, a wait or a block: concrete, countable, each a sentence. */
  problems: string[];
  /** A button on the card that solves the problem. */
  fix?: ComponentFix;
};

export type PipelineInfrastructure = {
  id: "scheduler-heartbeat";
  name: "Scheduler heartbeat";
  status: ComponentStatus;
  reason: string;
  /** Latest evidence of any scheduled occurrence. */
  lastActivityAt: string | null;
  jobs: { key: JobKey; enabled: boolean; lastActivityAt: string | null }[];
};

export type PipelineComponentsView = {
  generatedAt: string;
  components: PipelineComponent[];
  infrastructure: PipelineInfrastructure[];
};

const KIND: Record<StageId, ComponentKind> = {
  "email-intake": "job",
  "ats-source-scan": "job",
  "unified-intake-queue": "store",
  "opportunity-extraction": "stage",
  "posting-enrichment": "stage",
  "canonical-postings": "store",
  "opportunity-ranking": "job",
  "ats-source-discovery": "job",
};

const JOB_OF: Partial<Record<StageId, JobKey>> = Object.fromEntries(
  JOB_KEYS.map((k) => [jobDef(k).targetStage, k]),
) as Partial<Record<StageId, JobKey>>;

const DEAD_SOURCE_SQL = `registry_status = 'enabled' AND scan_status = 'error' AND last_error LIKE 'HTTP 404%'`;

/** Turns off the job boards that no longer exist; returns how many. */
export async function disableDeadSources(db: DbDriver): Promise<number> {
  return (await db.query(`UPDATE sources SET registry_status = 'disabled' WHERE ${DEAD_SOURCE_SQL} RETURNING id`)).length;
}

async function countAsync(db: DbDriver, sql: string, ...params: (string | number)[]): Promise<number> {
  return Number((await db.query<{ n: number }>(sql, params))[0]?.n ?? 0);
}

async function scalarAsync(db: DbDriver, sql: string, ...params: (string | number)[]): Promise<string | null> {
  return (await db.query<{ v: string | null }>(sql, params))[0]?.v ?? null;
}

async function groupCountsAsync(db: DbDriver, sql: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const r of await db.query<{ k: string | null; n: number }>(sql)) out[r.k ?? "none"] = Number(r.n);
  return out;
}

type JobConfig = { enabled: boolean; mode: string; pollIntervalMinutes: number };

function jobConfig(key: JobKey, s: Awaited<ReturnType<typeof getRuntimeSettingsAsync>>): JobConfig {
  switch (key) {
    case "gmail-intake": return { enabled: s.intakeEnabled, mode: s.mode, pollIntervalMinutes: s.pollIntervalMinutes };
    case "scan": return { enabled: s.scanEnabled, mode: s.scanMode, pollIntervalMinutes: s.scanPollIntervalMinutes };
    case "rank": return { enabled: s.rankEnabled, mode: s.rankMode, pollIntervalMinutes: s.rankPollIntervalMinutes };
    case "discovery": return { enabled: s.discoveryEnabled, mode: s.discoveryMode, pollIntervalMinutes: s.discoveryPollIntervalMinutes };
  }
}

function lastAt(o: OccurrenceRow | null): string | null {
  return o?.finished_at ?? o?.started_at ?? null;
}

const TIME_METRICS: ReadonlySet<string> = new Set(["lastScanRunAt", "oldestPendingAt", "lastScoredAt"]);

/** A stored UTC instant as the server wall clock a person reads. */
function onServerClock(iso: string): string {
  return systemTimestamp(new Date(iso));
}

/** Status of a job from its desired state and its latest recorded occurrence. */
function jobStatus(cfg: JobConfig, o: OccurrenceRow | null): { status: ComponentStatus; reason: string; problems: string[] } {
  if (!cfg.enabled) return { status: "idle", reason: "Disabled by configuration; it does not run.", problems: [] };
  if (!o) return { status: "unknown", reason: "Enabled, but no run has been recorded yet.", problems: [] };
  if (o.status === "failed") {
    const why = o.failure_class ?? o.error_message ?? "no reason recorded";
    return { status: "error", reason: `The last run failed (${why}).`, problems: [`Last run failed on ${humanizeTimestamp(onServerClock(o.finished_at ?? o.started_at ?? o.scheduled_for))}: ${why}`] };
  }
  if (o.status !== "completed") return { status: "attention", reason: `The last run is '${o.status}'.`, problems: [`Last run status is '${o.status}'`] };
  return { status: "ok", reason: "The last run completed.", problems: [] };
}

const WORST: ComponentStatus[] = ["error", "attention", "unknown", "ok", "idle"];
function worst(...s: ComponentStatus[]): ComponentStatus {
  for (const w of WORST) if (s.includes(w)) return w;
  return "ok";
}

export async function getPipelineComponentsAsync(db: DbDriver, now: Date = new Date()): Promise<PipelineComponentsView> {
  const settings = await getRuntimeSettingsAsync(db);
  const nowIso = now.toISOString();
  const byStage = new Map(STAGES.map((s) => [s.id, s]));
  const components: PipelineComponent[] = [];

  // ---- shared facts -------------------------------------------------------
  // A superseded envelope was replaced by a later scan of the same source: history, not a failure.
  const queue = await groupCountsAsync(db,
    `SELECT CASE WHEN status = 'failed' AND last_error LIKE '%"class":"superseded_run"%' THEN 'superseded' ELSE status END AS k, COUNT(*) AS n FROM intake_items GROUP BY 1`);
  const queueTotal = Object.values(queue).reduce((a, b) => a + b, 0);
  const staleLeases = await countAsync(db, "SELECT COUNT(*) AS n FROM intake_items WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?", nowIso);
  const extraction = await groupCountsAsync(db, "SELECT extraction_status AS k, COUNT(*) AS n FROM intake_items WHERE extraction_status IS NOT NULL GROUP BY extraction_status");
  const enrichment = await groupCountsAsync(db, "SELECT outcome AS k, COUNT(*) AS n FROM posting_enrichment_events GROUP BY outcome");
  const enrichmentTotal = Object.values(enrichment).reduce((a, b) => a + b, 0);

  for (const id of Object.keys(KIND) as StageId[]) {
    const stage = byStage.get(id);
    if (!stage) throw new Error(`stage '${id}' missing from the pipeline registry`);
    const kind = KIND[id];
    const jobKey = JOB_OF[id] ?? null;
    const base = { id, name: stage.name, kind, schedulerKey: jobKey };
    const metrics: ComponentMetric[] = [];
    let status: ComponentStatus = "ok";
    let reason = "";
    let problems: string[] = [];
    let fix: ComponentFix | undefined;
    let lastActivityAt: string | null = null;
    let enabled: boolean | null = null;

    if (jobKey) {
      const cfg = jobConfig(jobKey, settings);
      const occ = await getLatestOccurrenceAsync(db, jobKey);
      enabled = cfg.enabled;
      lastActivityAt = lastAt(occ);
      ({ status, reason, problems } = jobStatus(cfg, occ));
      metrics.push({ key: "mode", label: "Schedule", value: cfg.mode === "daily" ? "daily" : `every ${cfg.pollIntervalMinutes} min` });
      metrics.push({ key: "lastRunStatus", label: "Last run", value: occ?.status ?? "none" });
    }

    switch (id) {
      case "email-intake": {
        metrics.push({ key: "processedMessages", label: "Messages processed (total)", value: await countAsync(db, "SELECT COUNT(*) AS n FROM gmail_intake_processed_messages") });
        metrics.push({ key: "failedRuns", label: "Failed runs (retained)", value: await countAsync(db, "SELECT COUNT(*) AS n FROM scheduler_occurrences WHERE job_key = 'gmail-intake' AND status = 'failed'") });
        metrics.push({ key: "completedRuns", label: "Completed runs (retained)", value: await countAsync(db, "SELECT COUNT(*) AS n FROM scheduler_occurrences WHERE job_key = 'gmail-intake' AND status = 'completed'") });
        break;
      }
      case "ats-source-scan": {
        const src = await groupCountsAsync(db, "SELECT scan_status AS k, COUNT(*) AS n FROM sources WHERE registry_status = 'enabled' GROUP BY scan_status");
        const enabledSources = Object.values(src).reduce((a, b) => a + b, 0);
        const run = (await db.query<{ timestamp: string; status: string; found: number; new_added: number; errors: number }>("SELECT timestamp, status, found, new_added, errors FROM scan_runs ORDER BY id DESC LIMIT 1"))[0];
        metrics.push({ key: "enabledSources", label: "Enabled ATS sources", value: enabledSources });
        metrics.push({ key: "sourcesInError", label: "Sources in error", value: src.error ?? 0 });
        metrics.push({ key: "lastScanRunAt", label: "Last scan run", value: run?.timestamp ?? null });
        metrics.push({ key: "lastScanRunStatus", label: "Last scan run status", value: run?.status ?? null });
        metrics.push({ key: "lastScanNewAdded", label: "Last scan: new postings", value: run?.new_added ?? null });
        if (!lastActivityAt) lastActivityAt = run?.timestamp ?? null;
        const dead = await countAsync(db, `SELECT COUNT(*) AS n FROM sources WHERE ${DEAD_SOURCE_SQL}`);
        if (dead) {
          problems.push(`${dead} job board(s) no longer exist (the site answers 404), so every scan of them fails. Turn them off.`);
          fix = { id: "disable-dead-sources", label: `Turn off ${dead} dead job board(s)` };
        }
        if (enabled && status === "ok" && problems.length) status = "attention";
        if (!enabled) reason = "Disabled by configuration; no source is being scanned.";
        break;
      }
      case "unified-intake-queue": {
        const failed = queue.failed ?? 0;
        const retry = queue.retry ?? 0;
        metrics.push({ key: "total", label: "Items in queue", value: queueTotal });
        for (const s of ["pending", "running", "retry", "failed", "partial", "success"]) metrics.push({ key: s, label: s[0].toUpperCase() + s.slice(1), value: queue[s] ?? 0 });
        metrics.push({ key: "staleLeases", label: "Expired leases", value: staleLeases });
        metrics.push({ key: "oldestPendingAt", label: "Oldest waiting item", value: await scalarAsync(db, "SELECT MIN(collected_at) AS v FROM intake_items WHERE status IN ('pending','retry')") });
        lastActivityAt = await scalarAsync(db, "SELECT MAX(updated_at) AS v FROM intake_items");
        if (staleLeases) problems.push(`${staleLeases} claimed item(s) have an expired lease (a crashed run); they return to retry on the next claim`);
        if (failed) problems.push(`${failed} item(s) failed permanently or exhausted their retries`);
        if (retry) problems.push(`${retry} item(s) are waiting for a retry`);
        if (queue.pending) problems.push(`${queue.pending} item(s) are waiting for extraction`);
        status = failed || staleLeases ? "error" : retry || queue.pending ? "attention" : "ok";
        reason = queueTotal === 0 ? "Empty: nothing is waiting and nothing has failed." : status === "ok" ? "Every item was handled." : problems[0];
        break;
      }
      case "opportunity-extraction": {
        const unrec = extraction.unrecognized ?? 0;
        metrics.push({ key: "extractedOk", label: "Extracted (ok)", value: extraction.ok ?? 0 });
        metrics.push({ key: "extractedPartial", label: "Partially extracted", value: extraction.partial ?? 0 });
        metrics.push({ key: "unrecognized", label: "Messages with no job in them", value: unrec });
        metrics.push({ key: "waiting", label: "Waiting in the queue", value: (queue.pending ?? 0) + (queue.retry ?? 0) });
        metrics.push({ key: "failed", label: "Failed", value: queue.failed ?? 0 });
        lastActivityAt = await scalarAsync(db, "SELECT MAX(updated_at) AS v FROM intake_items WHERE status IN ('success','partial','failed')");
        if (queue.failed) problems.push(`${queue.failed} item(s) failed extraction`);
        status = queue.failed ? "error" : (queue.pending ?? 0) + (queue.retry ?? 0) > 0 ? "attention" : queueTotal === 0 ? "unknown" : "ok";
        reason = queueTotal === 0 ? "No item has gone through the queue yet." : status === "ok" ? "Every claimed item was extracted." : problems[0] ?? "Items are waiting for extraction.";
        break;
      }
      case "posting-enrichment": {
        const bad = (enrichment.blocked ?? 0) + (enrichment.ambiguous ?? 0) + (enrichment.unresolved ?? 0);
        metrics.push({ key: "decisions", label: "Identity decisions (total)", value: enrichmentTotal });
        for (const o of ["created", "merged", "duplicate", "ambiguous", "blocked", "unresolved"]) metrics.push({ key: o, label: o[0].toUpperCase() + o.slice(1), value: enrichment[o] ?? 0 });
        lastActivityAt = await scalarAsync(db, "SELECT MAX(created_at) AS v FROM posting_enrichment_events");
        status = enrichmentTotal === 0 ? "unknown" : "ok";
        reason = enrichmentTotal === 0 ? "No identity decision has been recorded yet." : bad ? `${bad} link(s) could not be matched to one job (blocked or ambiguous pages); nothing to do.` : "Every recorded link was resolved.";
        break;
      }
      case "canonical-postings": {
        const postings = await countAsync(db, "SELECT COUNT(*) AS n FROM postings");
        const noFacts = await countAsync(db, "SELECT COUNT(*) AS n FROM postings p WHERE NOT EXISTS (SELECT 1 FROM posting_facts f WHERE f.posting_id = p.id)");
        const noSource = await countAsync(db, "SELECT COUNT(*) AS n FROM postings p WHERE NOT EXISTS (SELECT 1 FROM posting_sources s WHERE s.posting_id = p.id)");
        metrics.push({ key: "postings", label: "Postings", value: postings });
        metrics.push({ key: "sources", label: "Source links", value: await countAsync(db, "SELECT COUNT(*) AS n FROM posting_sources") });
        metrics.push({ key: "snapshots", label: "Snapshots", value: await countAsync(db, "SELECT COUNT(*) AS n FROM posting_snapshots") });
        metrics.push({ key: "facts", label: "Facts rows", value: await countAsync(db, "SELECT COUNT(*) AS n FROM posting_facts") });
        metrics.push({ key: "withoutFacts", label: "Postings without facts", value: noFacts });
        metrics.push({ key: "withoutSource", label: "Postings without a source link", value: noSource });
        lastActivityAt = await scalarAsync(db, "SELECT MAX(updated_at) AS v FROM postings");
        if (noSource) problems.push(`${noSource} posting(s) have no source link (integrity)`);
        if (noFacts) problems.push(`${noFacts} posting(s) have no facts row`);
        status = noSource ? "error" : noFacts ? "attention" : postings === 0 ? "unknown" : "ok";
        reason = postings === 0 ? "No posting is stored yet." : status === "ok" ? `${postings} postings, each with a source and facts.` : problems[0];
        break;
      }
      case "opportunity-ranking": {
        const postings = await countAsync(db, "SELECT COUNT(*) AS n FROM postings");
        const unscored = await countAsync(db, `SELECT COUNT(*) AS n FROM postings p WHERE NOT EXISTS (SELECT 1 FROM posting_matches s WHERE s.posting_id = p.id AND s.resume_version_id = ${ACTIVE_RESUME_VERSION_SQL})`);
        // Only eligible postings are ranked: the other unscored ones are excluded by design and are not a problem.
        const waiting = await countAsync(db, `SELECT COUNT(*) AS n FROM postings p WHERE NOT EXISTS (SELECT 1 FROM posting_matches s WHERE s.posting_id = p.id AND s.resume_version_id = ${ACTIVE_RESUME_VERSION_SQL}) AND ${ELIGIBLE_SQL}`);
        const excluded = unscored - waiting;
        metrics.push({ key: "scored", label: "Postings scored", value: postings - unscored });
        metrics.push({ key: "unscored", label: "Postings not scored", value: unscored });
        metrics.push({ key: "unscoredNotEligible", label: "Not scored: not eligible (held, unverified or expired)", value: excluded });
        metrics.push({ key: "lastScoredAt", label: "Last score written", value: await scalarAsync(db, "SELECT MAX(scored_at) AS v FROM posting_matches") });
        if (!lastActivityAt) lastActivityAt = await scalarAsync(db, "SELECT MAX(scored_at) AS v FROM posting_matches");
        if (waiting) problems.push(`${waiting} eligible posting(s) have no score`);
        if (waiting && status === "ok") status = "attention";
        if (excluded && status === "ok") reason = `${excluded} posting(s) are not scored by design: held by onboarding, unverified or expired.`;
        if (!enabled && unscored) reason = `Disabled by configuration; ${unscored} posting(s) are not scored.`;
        break;
      }
      case "ats-source-discovery": {
        const run = (await db.query<{ started_at: string; finished_at: string | null; status: string; candidates: number; proposed_created: number; errors: number; error_message: string | null }>("SELECT started_at, finished_at, status, candidates, proposed_created, errors, error_message FROM discovery_runs ORDER BY id DESC LIMIT 1"))[0];
        metrics.push({ key: "proposedSources", label: "Proposed sources (awaiting promotion)", value: await countAsync(db, "SELECT COUNT(*) AS n FROM sources WHERE registry_status = 'proposed'") });
        metrics.push({ key: "runs", label: "Discovery runs", value: await countAsync(db, "SELECT COUNT(*) AS n FROM discovery_runs") });
        metrics.push({ key: "lastDiscoveryRunStatus", label: "Last discovery run status", value: run?.status ?? null });
        metrics.push({ key: "lastDiscoveryRunCandidates", label: "Last run: candidates", value: run?.candidates ?? null });
        if (!lastActivityAt) lastActivityAt = run?.finished_at ?? run?.started_at ?? null;
        if (run && run.errors > 0) {
          problems.push(`The last discovery run recorded ${run.errors} error(s)${run.error_message ? `: ${run.error_message}` : ""}`);
          if (status === "ok") status = "attention";
        }
        break;
      }
    }

    components.push({
      ...base, enabled, status, reason, problems, fix,
      lastActivityAt: lastActivityAt && onServerClock(lastActivityAt),
      metrics: metrics.map((m) => (TIME_METRICS.has(m.key) && typeof m.value === "string" ? { ...m, value: onServerClock(m.value) } : m)),
    });
  }


  // ---- infrastructure: the scheduler heartbeat (not a pipeline stage) -------
  const jobs = await Promise.all(JOB_KEYS.map(async (key) => {
    const cfg = jobConfig(key, settings);
    return { key, enabled: cfg.enabled, cfg, occ: await getLatestOccurrenceAsync(db, key) };
  }));
  const enabledJobs = jobs.filter((j) => j.enabled);
  const stale = enabledJobs.filter((j) => {
    const at = lastAt(j.occ);
    if (!at) return true;
    if (j.cfg.mode !== "interval") return false;
    return now.getTime() - Date.parse(at) > j.cfg.pollIntervalMinutes * 60_000 * 3 + 12 * 3_600_000; // outside the active window a gap is normal
  });
  let hbStatus: ComponentStatus;
  let hbReason: string;
  if (enabledJobs.length === 0) { hbStatus = "idle"; hbReason = "No scheduled job is enabled."; }
  else if (stale.length) { hbStatus = "attention"; hbReason = `No recent evidence of a run for: ${stale.map((j) => j.key).join(", ")}.`; }
  else { hbStatus = "ok"; hbReason = "Every enabled scheduled job has recent run evidence."; }
  const latestActivity = jobs.map((j) => lastAt(j.occ)).filter((x): x is string => !!x).sort().at(-1);
  const infrastructure: PipelineInfrastructure[] = [{
    id: "scheduler-heartbeat",
    name: "Scheduler heartbeat",
    status: worst(hbStatus),
    reason: hbReason,
    lastActivityAt: latestActivity ? onServerClock(latestActivity) : null,
    jobs: jobs.map((j) => ({ key: j.key, enabled: j.enabled, lastActivityAt: lastAt(j.occ) })),
  }];

  return { generatedAt: nowIso, components, infrastructure };
}
