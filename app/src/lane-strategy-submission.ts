// persistence-role: store — writes only through the Strategy catalog owner (lane_strategy_history); reads canonical tables
// src/lane-strategy-submission.ts — Taiga SCOPE Task #893 (ADR-0079): the whole Strategy submission surface of a lane.
//   submitLaneStrategy   ONE validated declarative Strategy (validated once by provider-recipe.ts) is recorded in the lane's Strategy
//                        history and becomes the next Strategy the normal Discovery run attempts (nextLaneStrategy).
//                        No draft, version, candidate, case, receipt, promotion or expedite step. Invalid or already-failed payload = zero mutation. No worker is invoked.
//   readUnresolvedLanes  the context a fresh session needs: Unresolved lanes with sample postings/evidence and the prior attempts.
import type { DbDriver } from "./db/driver.ts";
import { getLane, listLanes, listStrategyAttempts, nextLaneStrategy, submitStrategy } from "./lane-strategy-catalog.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { RECIPE_SCHEMA_VERSION, validateLaneStrategy, type RecipeSpec } from "./provider-recipe.ts";

export type SubmitResult = { ok: true; lane: string; fingerprint: string; submittedAt: string } | { ok: false; error: string };

export async function submitLaneStrategy(db: DbDriver, lane: string, spec: unknown, by: string, now: string): Promise<SubmitResult> {
  if (!(await getLane(db, lane))) return { ok: false, error: "lane_not_found" };
  const v = validateLaneStrategy(spec);
  if (!v.ok) return { ok: false, error: `invalid_recipe: ${v.errors.join("; ")}` };
  const s = spec as RecipeSpec;
  if (s.provider !== lane) return { ok: false, error: "spec_provider_must_equal_lane" };
  if (s.board) return { ok: false, error: "lane_strategy_has_no_board" };
  const r = await submitStrategy(db, lane, s, by, now);
  return r.ok ? { ok: true, lane, fingerprint: r.fingerprint, submittedAt: now } : r;
}

/** The generic reader as a declarative Strategy: succeeds only on a page that carries a schema.org JobPosting with a title and an employer. */
export const structuredDataStrategy = (lane: string): RecipeSpec => ({
  schemaVersion: RECIPE_SCHEMA_VERSION,
  provider: lane,
  steps: [{ op: "extract", field: "title", jsonPath: "title" }, { op: "extract", field: "company", jsonPath: "hiringOrganization.name" }],
});

/**
 * A lane with no strategy at all is offered the structured-data Strategy as an ordinary submission: the Discovery run still has to prove it.
 * A lane with a built-in, an active recipe or a submitted Strategy is left alone; one that already failed it this cycle is refused by the submission.
 */
export async function offerStructuredDataStrategy(db: DbDriver, lane: string, now: string): Promise<void> {
  const next = await nextLaneStrategy(db, lane);
  if (next && next.kind === null) await submitLaneStrategy(db, lane, structuredDataStrategy(lane), "structured-data", now);
}

export interface UnresolvedLane {
  lane: string;
  lifecycle: string;
  attempts: Awaited<ReturnType<typeof listStrategyAttempts>>;
  sampleSources: { postingId: number; url: string | null; title: string; failureClass: string | null; reason: string | null; httpStatus: number | null }[];
}

/** Unresolved lanes (every Strategy failed once), or one lane when `lane` is given, with sample postings and the prior attempts. */
export async function readUnresolvedLanes(db: DbDriver, lane?: string): Promise<UnresolvedLane[]> {
  const out: UnresolvedLane[] = [];
  const hosts = (await db.query<{ provider: string }>("SELECT DISTINCT provider FROM retrieval_retries")).map((h) => h.provider);
  for (const e of await listLanes(db)) {
    if (lane && e.lane !== lane) continue;
    if (e.lifecycle !== "discovery" && e.lifecycle !== "revalidating") continue;
    if ((await nextLaneStrategy(db, e.lane)) !== null) continue;
    const mine = hosts.filter((h) => onboardingScopeOf(`https://${h}/`).provider === e.lane);
    const sampleSources = mine.length === 0 ? [] : (await db.query<{ posting_id: number; url: string | null; title: string; failure_class: string | null; reason: string | null; http_status: number | null }>(
      `SELECT r.posting_id, (SELECT ps.canonical_url FROM posting_sources ps WHERE ps.posting_id = p.id ORDER BY ps.id LIMIT 1) AS url, p.title, r.failure_class, r.reason, r.http_status
         FROM retrieval_retries r JOIN postings p ON p.id = r.posting_id WHERE r.provider IN (${mine.map(() => "?").join(",")}) ORDER BY r.updated_at DESC, r.id DESC LIMIT 5`, mine))
      .map((r) => ({ postingId: r.posting_id, url: r.url, title: r.title, failureClass: r.failure_class, reason: r.reason, httpStatus: r.http_status }));
    out.push({ lane: e.lane, lifecycle: e.lifecycle, attempts: await listStrategyAttempts(db, e.lane), sampleSources });
  }
  return out;
}
