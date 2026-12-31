// src/retrieval-ladder.ts — the single retrieval entry point. Taiga SCOPE Story #449 / Task #461, Atlas ADR-0060.
//
// provider (known single-job API) -> http -> firefox -> webkit -> an explicit outcome. Pure orchestration: stage executors,
// the host pacer, the clock and the pacing policy are injected; the module reads no configuration, writes no database and
// never changes a URL, identity, dedup key or provenance. Every stage result is judged by the identity guard (ADR-0059).
import { diagnose } from "./recipe-diagnosis.ts";
import { runRecipe, type RecipeRef } from "./recipe-engine.ts";
import type { RecipeSpec } from "./provider-recipe.ts";
import { buildEvidence, type EvidenceRecord } from "./retrieval-evidence.ts";
import { retrievalIdKey, verifyRetrievedContent, type GuardResult, type IdentityOutcome, type RetrievalResult, type RetrievedPageFields, type StoredPostingFacts } from "./posting-identity-guard.ts";

export type LadderStage = "provider" | "http" | "firefox" | "webkit";

export interface LadderRequest {
  /** The stored/provenance URL and the facts the posting holds. Never modified. */
  posting: StoredPostingFacts;
  /** The URL to request; defaults to `deriveRetrievalUrl(posting.url)`. */
  retrievalUrl?: string;
  /** Live checkpoint: called with the method/stage name right before each executor runs (Task #708). Never affects the verdict. */
  onStage?(stage: string): void | Promise<void>;
  /** Task #776: a yielded run resumes at the stage it stopped before; completed stages are not repeated. */
  resume?: LadderResume;
}

/** What a paced ladder persists so the next run continues at `stage` with the prior-stage evidence (no network call is invented). */
export interface LadderResume {
  stage: LadderStage;
  attempts: StageAttempt[];
  best: { outcome: IdentityOutcome; reason: string; stage: LadderStage } | null;
}

/** What a stage returns: the guard's input, plus a Retry-After the response carried. */
export interface StageResponse extends RetrievalResult {
  retryAfterSeconds?: number | null;
}

export interface StageExecutor {
  stage: LadderStage;
  /** False when the stage cannot handle this URL at all (e.g. no known provider API). */
  applies(retrievalUrl: string, posting: StoredPostingFacts): boolean;
  /** Presence of the stage's browser/libraries; omitted for stages that need none. */
  presence?(): Promise<{ available: boolean; reason: string | null }>;
  run(retrievalUrl: string, posting: StoredPostingFacts): Promise<StageResponse>;
}

/** Caller-supplied: the ladder has no pacing defaults (ADR-0057). */
export interface LadderPolicy {
  /** Minimum milliseconds between two requests to the same host. */
  minSpacingMs(host: string): number;
  /** A Retry-After above this is not waited for: the ladder reports `rate_limited` instead. */
  retryAfterCeilingSeconds: number;
}

export interface HostPacer {
  wait(host: string, minSpacingMs: number): Promise<void>;
  /** Milliseconds until `host` may be requested again; 0 when it may be requested now. Never sleeps and never marks the host. */
  remainingMs(host: string, minSpacingMs: number): number;
  /** Records a request to `host` made now (the non-sleeping twin of the mark `wait` leaves). */
  mark(host: string): void;
}

/** Thrown by a non-waiting ladder when the host spacing has not elapsed: the stage did not run, the caller yields. */
export class PacedWait extends Error {
  readonly remainingMs: number;
  constructor(remainingMs: number) { super("paced_wait"); this.remainingMs = remainingMs; }
}

export function createHostPacer(now: () => number, sleep: (ms: number) => Promise<void>): HostPacer {
  const last = new Map<string, number>();
  return {
    remainingMs(host, minSpacingMs) {
      const prev = last.get(host);
      return prev == null ? 0 : Math.max(0, prev + minSpacingMs - now());
    },
    mark(host) { last.set(host, now()); },
    async wait(host, minSpacingMs) {
      const prev = last.get(host);
      if (prev != null) {
        const remaining = prev + minSpacingMs - now();
        if (remaining > 0) await sleep(remaining);
      }
      last.set(host, now());
    },
  };
}

export interface LadderDeps {
  executors: StageExecutor[];
  policy: LadderPolicy;
  pacer: HostPacer;
  sleep(ms: number): Promise<void>;
  /** Active recipe of this lane (Task #662), loaded by the caller. Annotates evidence only; it never changes the verdict. */
  recipe?: { ref: RecipeRef; spec: RecipeSpec } | null;
  /**
   * Task #776: never sleep in-process. An unmet host spacing makes the stage not run (`PacedWait`) and the ladder returns a paced
   * outcome with the exact resume point; a Retry-After is not waited for here (the worker settles it as a 429 and schedules it).
   */
  noWait?: boolean;
  /** Clock for the paced outcome's due time (defaults to Date.now); the pacer's own clock is injected separately. */
  now?: () => number;
}

export interface StageAttempt {
  stage: LadderStage;
  ran: boolean;
  outcome: IdentityOutcome | null;
  reason: string;
}

export interface LadderOutcome {
  outcome: IdentityOutcome;
  accepted: boolean;
  /** The stage that produced the final outcome; null when no stage ran. */
  stage: LadderStage | null;
  reason: string;
  retrievalUrl: string;
  attempts: StageAttempt[];
  retryAfterSeconds?: number;
  /** Task #776: set when the ladder stopped BEFORE a stage because the host spacing has not elapsed; no network call was made for it. */
  paced?: { untilMs: number; resume: LadderResume };
  /** Page fields, only when `accepted`. */
  page?: RetrievedPageFields;
  guard?: GuardResult;
  /** Provenance of the verdict (Task #661): which rung, which signal. */
  evidence?: EvidenceRecord;
}

const EXCERPT_CHARS = 600;
const STAGE_ORDER: LadderStage[] = ["provider", "http", "firefox", "webkit"];
const RANK: Record<IdentityOutcome, number> = { verified: 6, mismatch: 5, listing_or_expired: 4, rate_limited: 3, blocked: 2, unverifiable: 1, unavailable: 0 };
const FINAL_EXPIRED_REASONS = new Set(["expired_redirect", "expired_text", "expired_text_explicit", "expired_valid_through"]);

/**
 * The retrieval URL for a stored URL. A LinkedIn job link (`/comm/jobs/view/<id>`, slug forms) is requested in its public
 * form `https://www.linkedin.com/jobs/view/<id>` (PO decision 2026-10-13). A new string is returned; the stored URL, the
 * canonical URL, identity, dedup key and provenance are never touched.
 */
export function deriveRetrievalUrl(storedUrl: string): string {
  const key = retrievalIdKey(storedUrl);
  if (key?.startsWith("linkedin:")) return `https://www.linkedin.com/jobs/view/${key.slice("linkedin:".length)}`;
  // iCIMS serves the job inside an iframe: the plain job URL answers a "Contact us" shell, the iframe form carries the job
  // (and its JSON-LD). Same job, same identity; only the requested form differs.
  if (/^https?:\/\/[\w-]+\.icims\.com\/jobs\/\d+\/[^/?#]+\/job(?:$|[?#])/i.test(storedUrl) && !/[?&]in_iframe=/i.test(storedUrl)) {
    return `${storedUrl.replace(/#.*$/, "")}${storedUrl.includes("?") ? "&" : "?"}in_iframe=1`;
  }
  return storedUrl;
}

/** True when no further stage can change this result (ADR-0060 decision 4). */
export function isFinalResult(outcome: IdentityOutcome, reason: string): boolean {
  switch (outcome) {
    case "verified":
    case "mismatch":
    case "rate_limited":
      return true;
    case "listing_or_expired":
      return FINAL_EXPIRED_REASONS.has(reason);
    case "unverifiable":
      return reason === "stored_title_unusable";
    case "unavailable":
      return reason === "http_404" || reason === "http_410";
    default:
      return false;
  }
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};

async function runStage(exec: StageExecutor, url: string, posting: StoredPostingFacts, deps: LadderDeps): Promise<StageResponse> {
  const host = hostOf(url);
  if (deps.noWait) {
    const remaining = deps.pacer.remainingMs(host, deps.policy.minSpacingMs(host));
    if (remaining > 0) throw new PacedWait(remaining);
    deps.pacer.mark(host);
  } else {
    await deps.pacer.wait(host, deps.policy.minSpacingMs(host));
  }
  return exec.run(url, posting);
}

/** Runs the ladder for one posting. Each stage is tried at most once (the http stage may wait out one Retry-After and repeat). */
export async function retrieveJobContent(request: LadderRequest, deps: LadderDeps): Promise<LadderOutcome> {
  const retrievalUrl = request.retrievalUrl ?? deriveRetrievalUrl(request.posting.url);
  const prior = request.resume ?? null;
  const attempts: StageAttempt[] = prior ? [...prior.attempts] : [];
  let best: { outcome: IdentityOutcome; reason: string; stage: LadderStage; guard: GuardResult; response: StageResponse } | null = null;

  for (const stage of STAGE_ORDER) {
    const exec = deps.executors.find((e) => e.stage === stage);
    if (prior && STAGE_ORDER.indexOf(stage) < STAGE_ORDER.indexOf(prior.stage)) {
      // Completed before the yield: not repeated. A stage that merely did not apply back then is re-judged: support added since (a new
      // provider rung) must not stay invisible to a row that was parked at a later stage (Task #607, Ashby throttled rows).
      const stale = attempts.findIndex((a) => a.stage === stage && !a.ran && a.reason === "not_applicable");
      if (stale < 0 || !exec?.applies(retrievalUrl, request.posting)) continue;
      attempts.splice(stale, 1);
    }
    if (!exec || !exec.applies(retrievalUrl, request.posting)) {
      attempts.push({ stage, ran: false, outcome: null, reason: "not_applicable" });
      continue;
    }
    if (exec.presence) {
      const p = await exec.presence();
      if (!p.available) {
        attempts.push({ stage, ran: false, outcome: "unavailable", reason: p.reason ?? "stage_unavailable" });
        continue;
      }
    }

    try { await request.onStage?.(stage); } catch { /* telemetry never changes a verdict */ }
    let response: StageResponse;
    try {
      response = await runStage(exec, retrievalUrl, request.posting, deps);
    } catch (e) {
      if (e instanceof PacedWait) {
        // The stage did not run: no attempt is recorded for it. Everything learned so far is carried to the resume point.
        const carried = best ? { outcome: best.outcome, reason: best.reason, stage: best.stage } : prior?.best ?? null;
        return { outcome: carried?.outcome ?? "unavailable", accepted: false, stage: null, reason: "paced_wait", retrievalUrl, attempts, paced: { untilMs: (deps.now?.() ?? Date.now()) + e.remainingMs, resume: { stage, attempts, best: carried } } };
      }
      response = { retrievalUrl, finalUrl: null, httpStatus: null, failed: true, page: null, retryAfterSeconds: null };
      attempts.push({ stage, ran: true, outcome: "unavailable", reason: `stage_error:${(e as Error).message.slice(0, 80)}` });
      if (!best) best = { outcome: "unavailable", reason: "request_failed", stage, guard: verifyRetrievedContent(request.posting, response), response };
      continue;
    }

    let guard = verifyRetrievedContent(request.posting, response);
    // One bounded wait for a 429 on the http stage; never repeated, never escalated to a heavier client.
    if (!deps.noWait && guard.outcome === "rate_limited" && stage === "http" && response.retryAfterSeconds != null && response.retryAfterSeconds <= deps.policy.retryAfterCeilingSeconds) {
      await deps.sleep(response.retryAfterSeconds * 1000);
      try {
        response = await runStage(exec, retrievalUrl, request.posting, deps);
        guard = verifyRetrievedContent(request.posting, response);
      } catch {
        // keep the first 429
      }
    }

    const reason = guard.evidence.reasons[0] ?? "";
    attempts.push({ stage, ran: true, outcome: guard.outcome, reason });
    // A final statement (the provider said the job is gone, expired, another job...) is authoritative: it is never replaced by
    // an earlier attempt that merely ranks higher (a challenge page followed by HTTP 410 from a stage that got through).
    const final = isFinalResult(guard.outcome, reason);
    if (final || !best || RANK[guard.outcome] > RANK[best.outcome]) best = { outcome: guard.outcome, reason, stage, guard, response };
    if (final) break;
  }

  // A resumed run whose remaining stages did not beat what the earlier stages already established keeps the earlier verdict.
  if (prior?.best && (!best || RANK[prior.best.outcome] > RANK[best.outcome])) {
    const evidence = buildEvidence({ stage: prior.best.stage, outcome: prior.best.outcome, reason: prior.best.reason });
    evidence.diagnosis = diagnose(evidence).diagnosis;
    return { outcome: prior.best.outcome, accepted: false, stage: prior.best.stage, reason: prior.best.reason, retrievalUrl, attempts, evidence };
  }
  if (!best) {
    return { outcome: "unavailable", accepted: false, stage: null, reason: "no_stage_ran", retrievalUrl, attempts };
  }
  const out: LadderOutcome = { outcome: best.outcome, accepted: best.guard.accepted, stage: best.stage, reason: best.reason, retrievalUrl, attempts, guard: best.guard };
  if (best.outcome === "rate_limited" && best.response.retryAfterSeconds != null) out.retryAfterSeconds = best.response.retryAfterSeconds;
  if (best.guard.accepted && best.response.page) out.page = best.response.page;
  out.evidence = buildEvidence({ stage: best.stage, outcome: best.outcome, reason: best.reason, httpStatus: best.response.httpStatus ?? null, finalUrl: best.response.finalUrl ?? null, structured: best.response.page?.structured, recipe: deps.recipe?.ref });
  if (out.evidence.expiryEvidence && best.response.page?.text) out.evidence.excerpt = best.response.page.text.slice(0, EXCERPT_CHARS);
  if (deps.recipe && best.response.page) {
    const run = runRecipe(deps.recipe.spec, deps.recipe.ref, { text: best.response.page.text ?? "", json: best.response.page.jobPosting });
    if (run.ok) out.evidence.recipeReading = { signals: run.signals, missing: run.missing };
  }
  out.evidence.diagnosis = diagnose(out.evidence).diagnosis;
  return out;
}
