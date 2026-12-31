// src/posting-enrichment.ts — Posting Enrichment (ADR-0043 arrow A4): the stage between Opportunity
// Extraction and Canonical Postings. Taiga SCOPE Story #194 / Task #221 (Epic #186), ADR-0047, ADR-0013.
//
// It replaces the two temporary sinks of Story #193 (the Gmail `appendPending` and the scan's
// `appendToPipeline` write) with ONE identity decision, taken inside one transaction per opportunity:
//
//   created    no known source matches: posting, source, snapshot and facts are written (the posting is queued
//              as `pending`: the queue is `postings.queue_state`, Story #254);
//   merged     the opportunity is provably a posting already known (same canonical URL under another
//              origin, the same provider job id, or the same requisition through another URL form: jobIdentity): a source row and a snapshot are ADDED to that posting,
//              so provenance is kept; facts of the first sighting are not overwritten;
//   duplicate  the very same source (canonical URL + provider) was already recorded: nothing is written,
//              a rerun is a no-op;
//   ambiguous  two strong signals point at DIFFERENT postings: nothing is merged and nothing is written but
//              the event, so a human can see it;
//   blocked    the link resolved to a 401/403/429, a login wall or a captcha: the candidate is kept as a stub
//              (legacy behavior) with a `blocked` snapshot, but the URL proves nothing, so it never merges
//              by job id and never merges into a posting of another origin; the caller retries;
//   unresolved the request itself failed: legacy rejects the candidate; only the event is written.
//
// Never merged on: title, company, or title + company. Those are facts of a posting, not its identity.
import type { DbDriver } from "./db/driver.ts";
import { recordSnapshot, insertFacts, addCompensationBandOnce } from "./posting-store.ts";
import { getOrCreateCompany } from "./company-store.ts";
import { canonicalizePostingUrl, identityProvider, isWorkdayIdentityKey, jobIdentity, keepsBothOnTitleConflict, titlesCompatible, workdayTitlesCompatible } from "./posting-identity.ts";
import { registerConflict } from "./posting-identity-conflict-store.ts";
import { hasPostingUrl } from "./posting-queue-store.ts";
import { registerNewPosting } from "./retrieval-intake.ts";
import { decideEntryHold, holdPosting } from "./onboarding-eligibility-store.ts";
import {
  findPostingTitle, findSourcesByProviderJobId, findSourcesByQueueLink, findSourcesByUrl, findSourcesByUrlLike, insertPosting, insertSource, recordEnrichmentEvent,
  retargetSource, sourceWasBlocked, touchSource, type SourceRow,
} from "./posting-enrichment-store.ts";
import type { ResolutionClass } from "./link-resolution.ts";

/** Stage name recorded on the queue errors Posting Enrichment raises. */
export const ENRICHMENT_STAGE = "posting-enrichment";

import { readStaleMaxAgeDays } from "./liveness/stale-age.ts";
import { isTombstoned } from "./expired-auto-delete.ts";

export type EnrichmentOutcome = "created" | "merged" | "duplicate" | "ambiguous" | "blocked" | "unresolved";
export type EnrichmentOrigin = "email" | "ats";

export interface EnrichmentSnapshot {
  contentType: string;
  sourceMethod: string;
  payload: string | null;
  /** Capture status for a normally resolved link; a blocked link is always recorded as `blocked`. */
  captureStatus: "success" | "partial";
}

export interface PostingEnrichmentInput {
  origin: EnrichmentOrigin;
  /** Queue item and link position that produced this opportunity (ADR-0046); null without the queue. */
  intakeId?: number | null;
  linkIndex?: number | null;
  /** The URL to identify the posting by: the resolved URL (email) or the provider URL (ats). */
  url: string;
  resolution?: { status: string; class: ResolutionClass };
  /** `posting_sources.provider`: `gmail:<sender>` or the ATS provider name. */
  provider: string;
  sourceJobId?: string | null;
  company: string;
  title: string;
  location?: string | null;
  description?: string | null;
  /** Compensation the source itself published as structured fields (never read from description prose). `period` only when the source states one. */
  compensation?: { min?: number | null; max?: number | null; currency?: string | null; period?: string | null } | null;
  /** How the facts were obtained (ADR-0013): `verbatim` only for values copied from the source; defaults to it. */
  extractionMethod?: string;
  snapshot: EnrichmentSnapshot;
  /** The posting's own date (YYYY-MM-DD) when its origin knows one; stored on a created posting as `posted_at`. */
  postedAt?: string | null;
}

export interface PostingEnrichmentResult {
  outcome: EnrichmentOutcome;
  canonicalUrl: string;
  postingId: number | null;
  sourceId: number | null;
  /** True when a new candidate was queued (a created or blocked posting): the legacy "imported". */
  inserted: boolean;
  detail?: Record<string, unknown>;
}

async function recordEvent(db: DbDriver, input: PostingEnrichmentInput, canonicalUrl: string, outcome: EnrichmentOutcome, postingId: number | null, sourceId: number | null, detail?: Record<string, unknown>): Promise<void> {
  await recordEnrichmentEvent(db, {
    intakeId: input.intakeId ?? null, linkIndex: input.linkIndex ?? null, origin: input.origin, outcome,
    resolutionStatus: input.resolution?.status ?? null, postingId, sourceId, canonicalUrl, ...(detail ? { detail } : {}),
  });
}

function addSourceRow(db: DbDriver, postingId: number, input: PostingEnrichmentInput, canonicalUrl: string): Promise<number> {
  return insertSource(db, postingId, { provider: input.provider, sourceJobId: input.sourceJobId || null, canonicalUrl, intakeId: input.intakeId ?? null, linkIndex: input.linkIndex ?? null });
}

async function addSource(db: DbDriver, postingId: number, input: PostingEnrichmentInput, canonicalUrl: string, captureStatus: string): Promise<number> {
  const sourceId = await addSourceRow(db, postingId, input, canonicalUrl);
  await recordSnapshot(db, { postingSourceId: sourceId, contentType: input.snapshot.contentType, sourceMethod: input.snapshot.sourceMethod, payload: input.snapshot.payload, captureStatus });
  return sourceId;
}

/** Persists the source-published band, if it carries a usable amount. Idempotent per posting (addCompensationBandOnce). */
async function persistCompensation(db: DbDriver, postingId: number, input: PostingEnrichmentInput, factId: number | null): Promise<void> {
  const c = input.compensation;
  if (!c) return;
  const amount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const min = amount(c.min);
  const max = amount(c.max);
  if (min === null && max === null) return;
  const currency = typeof c.currency === "string" && c.currency.trim() ? c.currency.trim().toUpperCase() : null;
  const period = typeof c.period === "string" && c.period.trim() ? c.period.trim().toLowerCase() : null;
  await addCompensationBandOnce(db, { postingId, factId, minAmount: min, maxAmount: max, currency, period });
}

/** Decides and persists the identity of one opportunity. One transaction: all of it lands, or none. */
export function enrichPosting(db: DbDriver, input: PostingEnrichmentInput): Promise<PostingEnrichmentResult> {
  const canonicalUrl = canonicalizePostingUrl(input.url);
  const blocked = input.resolution?.class === "blocked";

  return db.transaction(async (tx) => {
    const finish = async (outcome: EnrichmentOutcome, postingId: number | null, sourceId: number | null, inserted: boolean, detail?: Record<string, unknown>) => {
      await recordEvent(tx, input, canonicalUrl, outcome, postingId, sourceId, detail);
      return { outcome, canonicalUrl, postingId, sourceId, inserted, ...(detail ? { detail } : {}) } satisfies PostingEnrichmentResult;
    };

    if (input.resolution?.class === "unresolved") return finish("unresolved", null, null, false);

    // A deleted posting is recognised by its tombstone and not re-created. A blocked answer proves nothing about the job id.
    // Recorded as a duplicate with no posting: the identity is known, and it is known to be gone.
    if (await isTombstoned(tx, { provider: input.provider, sourceJobId: blocked ? null : input.sourceJobId ?? null, canonicalUrl })) {
      return finish("duplicate", null, null, false, { reason: "tombstoned" });
    }

    const byUrl = await findSourcesByUrl(tx, canonicalUrl);
    // A blocked answer proves nothing about which posting this is: never look it up by job id.
    const byJobId = !blocked && input.sourceJobId
      ? await findSourcesByProviderJobId(tx, input.provider, input.sourceJobId)
      : ([] as SourceRow[]);

    // The same link of the same queue item seen again after a blocked answer: the retry resolved it, so
    // the stub is upgraded in place instead of leaving two postings for one link.
    if (!blocked && input.intakeId != null && input.linkIndex != null) {
      const same = await findSourcesByQueueLink(tx, input.intakeId, input.linkIndex, input.provider);
      const stub = same[0];
      if (stub && stub.canonical_url !== canonicalUrl) {
        if (await sourceWasBlocked(tx, stub.id)) {
          if (byUrl.some((r) => r.posting_id !== stub.posting_id)) {
            return finish("ambiguous", stub.posting_id, stub.id, false, { reason: "blocked_link_resolved_to_a_known_posting", upgradedFrom: stub.canonical_url, otherPostingIds: [...new Set(byUrl.map((r) => r.posting_id))] });
          }
          await retargetSource(tx, stub.id, canonicalUrl);
          await recordSnapshot(tx, { postingSourceId: stub.id, contentType: input.snapshot.contentType, sourceMethod: input.snapshot.sourceMethod, payload: input.snapshot.payload, captureStatus: input.snapshot.captureStatus });
          return finish("merged", stub.posting_id, stub.id, false, { reason: "blocked_link_resolved", upgradedFrom: stub.canonical_url });
        }
      }
    }

    // The same requisition reached through another URL form (a Workday site variant, boards.greenhouse.io vs
    // job-boards.greenhouse.io, a LinkedIn slug): only when the exact URL is unknown, only when the URL itself
    // proves the job (jobIdentity), and never for a blocked link. An exact URL match stays the decision as before.
    let byIdentity: SourceRow[] = [];
    let identityKey: string | null = null;
    if (!blocked && byUrl.length === 0) {
      const identity = jobIdentity(canonicalUrl);
      if (identity) {
        identityKey = identity.key;
        byIdentity = (await findSourcesByUrlLike(tx, identity.like)).filter((r) => r.canonical_url != null && jobIdentity(r.canonical_url)?.key === identity.key);
      }
    }

    // Story #382: when the identity belongs to a provider whose job id is shared by differently-titled listings (iCIMS), a
    // title that contradicts every posting already holding that identity is a NEW opportunity, not a merge. It is created
    // below and the pair is recorded as an identity conflict. A title that matches exactly one of them merges into it.
    const conflictTitles = new Map<number, string | null>();
    if (identityKey && keepsBothOnTitleConflict(identityKey) && byUrl.length === 0 && byJobId.length === 0 && byIdentity.length > 0) {
      const candidates = [...new Set(byIdentity.map((r) => r.posting_id))];
      const compatible: number[] = [];
      for (const id of candidates) {
        const title = await findPostingTitle(tx, id);
        conflictTitles.set(id, title);
        if (titlesCompatible(title, input.title)) compatible.push(id);
      }
      if (compatible.length === 0) byIdentity = [];
      else {
        conflictTitles.clear();
        if (compatible.length === 1) byIdentity = byIdentity.filter((r) => r.posting_id === compatible[0]);
      }
    }

    const postingIds = [...new Set([...byUrl, ...byJobId, ...byIdentity].map((r) => r.posting_id))];
    if (postingIds.length > 1) return finish("ambiguous", null, null, false, { reason: "strong_signals_disagree", postingIds });

    // A Workday requisition id proves the job, not the role name: the same id with a materially different title is an
    // identity conflict and is reported, never merged (Issue #355). Other providers keep their existing rule.
    if (postingIds.length === 1 && identityKey && isWorkdayIdentityKey(identityKey) && byUrl.length === 0) {
      const existingTitle = await findPostingTitle(tx, postingIds[0]);
      if (!workdayTitlesCompatible(existingTitle, input.title)) {
        return finish("ambiguous", postingIds[0], null, false, { reason: "identity_conflict_title", identityKey, existingTitle, incomingTitle: input.title });
      }
    }

    if (postingIds.length === 1) {
      const postingId = postingIds[0];
      const sameSource = byUrl.find((r) => r.provider === input.provider);
      if (sameSource) {
        await touchSource(tx, sameSource.id);
        await persistCompensation(tx, postingId, input, null);
        return finish("duplicate", postingId, sameSource.id, false);
      }
      if (blocked) return finish("ambiguous", postingId, null, false, { reason: "blocked_link_matches_another_origin", postingIds });
      const sourceId = await addSource(tx, postingId, input, canonicalUrl, input.snapshot.captureStatus);
      await persistCompensation(tx, postingId, input, null);
      const via = byUrl.length > 0 ? "canonical_url" : byJobId.length > 0 ? "provider_job_id" : "job_identity";
      return finish("merged", postingId, sourceId, false, { via, ...(via === "job_identity" ? { identityKey } : {}) });
    }

    // Unknown to the posting model: a new posting, queued as pending.
    // Inserted directly: the lookup-then-create helper of posting-store would match by provider job id again,
    // which this decision has already weighed (and, for a blocked link, deliberately refused).
    // Already older than the age limit: never created (again), even when its source still lists it.
    if (input.postedAt && Date.parse(input.postedAt) < Date.now() - (await readStaleMaxAgeDays(tx)) * 86_400_000) {
      return finish("duplicate", null, null, false, { reason: "too_old" });
    }
    const companyId = input.company ? await getOrCreateCompany(tx, input.company) : null;
    const postingId = await insertPosting(tx, { companyId, title: input.title || "", postedAt: input.postedAt ?? null });
    // Story #611: the ONE entry gate. Every origin (Gmail, ATS scan, manual add, runner) creates a posting here, so a
    // posting from a scope that is not onboarded is born held. A merge or a duplicate never touches the hold: a trusted
    // source arriving later does not release it, only a verified retrieval through the guard does.
    const hold = await decideEntryHold(tx, canonicalUrl);
    if (hold) await holdPosting(tx, postingId, hold);
    const sourceId = await addSourceRow(tx, postingId, input, canonicalUrl);
    const snapshotId = await recordSnapshot(tx, {
      postingSourceId: sourceId, contentType: input.snapshot.contentType, sourceMethod: input.snapshot.sourceMethod,
      payload: input.snapshot.payload, captureStatus: blocked ? "blocked" : input.snapshot.captureStatus,
    });
    const factId = await insertFacts(tx, {
      postingId, snapshotId, title: input.title || null, companyName: input.company || null,
      location: input.location ?? null, description: input.description ?? null, extractionMethod: input.extractionMethod ?? "verbatim",
    });
    await persistCompensation(tx, postingId, input, factId);
    // Story #451 (ADR-0063): a new posting enters the one retrieval process at the door. It is held in the retrieval queue
    // (and out of the Inbox) until the ladder and the identity guard have verified it; this registers, nothing more.
    await registerNewPosting(tx, { postingId, url: canonicalUrl, now: new Date().toISOString() });
    if (identityKey && conflictTitles.size > 0) {
      for (const [otherId, otherTitle] of conflictTitles) {
        await registerConflict(tx, {
          a: postingId, b: otherId, provider: identityProvider(identityKey), identityKey, reason: "title_incompatible",
          evidence: { titles: { [postingId]: input.title || null, [otherId]: otherTitle }, urls: { [postingId]: canonicalUrl }, detectedBy: "posting-enrichment" },
        });
      }
      return finish("created", postingId, sourceId, true, { identityConflictWith: [...conflictTitles.keys()], identityKey });
    }
    return finish(blocked ? "blocked" : "created", postingId, sourceId, true);
  });
}

/** Read-only twin of the dedup half of `enrichPosting`, for dry runs: would this URL be a duplicate? */
export function wouldBeDuplicate(db: DbDriver, url: string): Promise<boolean> {
  return hasPostingUrl(db, canonicalizePostingUrl(url));
}
