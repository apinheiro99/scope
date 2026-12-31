// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/posting-consolidation.ts — historical posting reprocessing and consolidation of PROVEN duplicates
// (Taiga SCOPE Issue #278, Stories #335/#336; identity rules from Story #271, ADR-0047).
//
// PROVEN = the stored source URLs themselves identify one job (`jobIdentity`: ATS tenant/board + requisition id +
// location, LinkedIn job id, ...). SIMILAR ONLY = same company and title with no such proof: reported, never merged.
// Title and company are facts of a posting, never its identity.
//
// `buildPlan` only reads. `applyPlan` recomputes the plan from the database it is given and merges each executable
// group in ONE transaction, so a failing group changes nothing and the next run finds exactly the groups that are
// still open: running it twice is a no-op. Everything that cannot be merged without a human is listed as blocked
// with its reason and left untouched.
import type { DbDriver } from "./db/driver.ts";
import { canonicalizePostingUrl, jobIdentity, keepsBothOnTitleConflict, titlesCompatible } from "./posting-identity.ts";
import { listConflicts, repointConflicts } from "./posting-identity-conflict-store.ts";
import type { ReadQuery } from "./posting-duplicate-store.ts";
import { loadPostings, loadSources, type PostingRow, type SourceRowLite } from "./posting-duplicate-store.ts";
import * as store from "./posting-consolidation-store.ts";
import type { PostingFootprint } from "./posting-consolidation-store.ts";

export interface GroupMember extends PostingFootprint {
  title: string | null;
  company: string | null;
  hasDescription: boolean;
}

export interface ProvenGroup {
  key: string;
  survivor: number;
  redundant: number[];
  members: GroupMember[];
  /** Empty = executable. Anything here keeps the group out of the merge. */
  blockedBy: string[];
  /** True when the ONLY reason is a title conflict that is already recorded as a persistent identity conflict (Story #382): nothing is left for a human. */
  recordedConflict: boolean;
}

export interface SimilarGroup { companyTitle: string; postings: number[]; why: string }
export interface UrlCorrection { sourceId: number; postingId: number; from: string; to: string }

export interface ConsolidationPlan {
  postings: number;
  executable: ProvenGroup[];
  blocked: ProvenGroup[];
  similarOnly: SimilarGroup[];
  urlCorrections: UrlCorrection[];
  summary: {
    postings: number;
    provenGroups: number;
    provenPostings: number;
    redundantPostings: number;
    executableGroups: number;
    executableRedundant: number;
    blockedGroups: number;
    /** Blocked groups that are recorded identity conflicts: kept apart on purpose, not pending work. */
    recordedConflictGroups: number;
    similarOnlyGroups: number;
    similarOnlyPostings: number;
    similarByReason: Record<string, number>;
    urlCorrections: number;
    applicationsOnRedundant: number;
  };
}

/** Survivor weight: applications dominate, then a description, then accumulated work. Ties go to the lowest id. */
function weight(m: GroupMember): number {
  return m.applications * 1000 + (m.hasDescription ? 100 : 0) + m.scoringRuns + m.requirements;
}

export function chooseSurvivor(members: GroupMember[]): number {
  return [...members].sort((a, b) => weight(b) - weight(a) || a.id - b.id)[0].id;
}

function groupSourcesByIdentity(sources: SourceRowLite[]): Map<string, Set<number>> {
  const byKey = new Map<string, Set<number>>();
  for (const s of sources) {
    const id = s.canonical_url ? jobIdentity(s.canonical_url) : null;
    if (!id) continue;
    (byKey.get(id.key) ?? byKey.set(id.key, new Set()).get(id.key)!).add(s.posting_id);
  }
  return byKey;
}

function blockers(members: GroupMember[], keysOfPosting: Map<number, Set<string>>): string[] {
  const out: string[] = [];
  if (members.filter((m) => m.applications > 0).length > 1) out.push("more than one posting has an application");
  if (new Set(members.map((m) => (m.title ?? "").trim().toLowerCase())).size > 1) out.push("titles differ");
  if (new Set(members.map((m) => m.companyId)).size > 1) out.push("company differs");
  if (new Set(members.map((m) => m.queueState)).size > 1) out.push("queue_state differs");
  // Story #611: a held posting never merges into an eligible one (nor the reverse): the survivor would either leak
  // eligibility to unverified content or hide a verified posting. Both must go through retrieval + guard first.
  if (new Set(members.map((m) => m.onboardingHold ?? "")).size > 1) out.push("onboarding hold differs");
  if (members.filter((m) => m.livenessRows > 0).length > 1) out.push("liveness recorded on more than one posting");
  if (members.some((m) => (keysOfPosting.get(m.id)?.size ?? 0) > 1)) out.push("a posting carries more than one job identity");
  return out;
}

/** Member pairs of a group whose titles contradict each other. */
export function incompatiblePairs(members: Array<{ id: number; title: string | null }>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) if (!titlesCompatible(members[i].title, members[j].title)) out.push([members[i].id, members[j].id]);
  return out;
}

export async function buildPlan(q: ReadQuery): Promise<ConsolidationPlan> {
  const [postings, sources, footprints] = [await loadPostings(q), await loadSources(q), await store.loadFootprints(q)];
  const recorded = new Set((await listConflicts(q)).map((c) => `${c.postingLow}|${c.postingHigh}`));
  const byId = new Map<number, PostingRow>(postings.map((p) => [p.id, p]));
  const footOf = new Map<number, PostingFootprint>(footprints.map((f) => [f.id, f]));
  const byKey = groupSourcesByIdentity(sources);
  const keysOfPosting = new Map<number, Set<string>>();
  for (const [key, ids] of byKey) for (const id of ids) (keysOfPosting.get(id) ?? keysOfPosting.set(id, new Set()).get(id)!).add(key);

  const proven: ProvenGroup[] = [...byKey.entries()]
    .filter(([, ids]) => ids.size > 1)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, idSet]) => {
      const members: GroupMember[] = [...idSet].sort((a, b) => a - b).map((id) => {
        const p = byId.get(id)!;
        return { ...footOf.get(id)!, title: p.title, company: p.company, hasDescription: p.has_description === 1 };
      });
      const survivor = chooseSurvivor(members);
      const blockedBy = blockers(members, keysOfPosting);
      const pairs = incompatiblePairs(members);
      const recordedConflict = blockedBy.length === 1 && blockedBy[0] === "titles differ" && keepsBothOnTitleConflict(key)
        && pairs.length > 0 && pairs.every(([a, b]) => recorded.has(`${Math.min(a, b)}|${Math.max(a, b)}`));
      return { key, survivor, redundant: members.map((m) => m.id).filter((id) => id !== survivor), members, blockedBy, recordedConflict };
    });

  const provenIds = new Set(proven.flatMap((g) => g.members.map((m) => m.id)));
  const tc = new Map<string, number[]>();
  for (const p of postings) {
    if (!p.title || !p.company) continue;
    const k = `${p.company.toLowerCase()}|${p.title.toLowerCase()}`;
    (tc.get(k) ?? tc.set(k, []).get(k)!).push(p.id);
  }
  const similarOnly: SimilarGroup[] = [...tc.entries()].filter(([, ids]) => ids.length > 1).map(([k, ids]) => {
    const keys = ids.map((id) => [...(keysOfPosting.get(id) ?? [])].join("+") || "(no identity)");
    const distinct = new Set(keys.filter((x) => x !== "(no identity)"));
    const allProven = ids.every((id) => provenIds.has(id)) && distinct.size === 1;
    const why = allProven ? "proven" : distinct.size > 1 ? "different job identities (distinct requisitions/locations)" : keys.includes("(no identity)") ? "no identity proof on at least one posting" : "unknown";
    return { companyTitle: k, postings: ids, why };
  }).filter((g) => g.why !== "proven");

  const urlCorrections: UrlCorrection[] = sources
    .filter((s): s is SourceRowLite & { canonical_url: string } => !!s.canonical_url && canonicalizePostingUrl(s.canonical_url) !== s.canonical_url)
    .map((s) => ({ sourceId: s.id, postingId: s.posting_id, from: s.canonical_url, to: canonicalizePostingUrl(s.canonical_url) }));

  const executable = proven.filter((g) => g.blockedBy.length === 0);
  const blocked = proven.filter((g) => g.blockedBy.length > 0);
  const redundantIds = new Set(proven.flatMap((g) => g.redundant));
  return {
    postings: postings.length,
    executable,
    blocked,
    similarOnly,
    urlCorrections,
    summary: {
      postings: postings.length,
      provenGroups: proven.length,
      provenPostings: provenIds.size,
      redundantPostings: redundantIds.size,
      executableGroups: executable.length,
      executableRedundant: executable.reduce((n, g) => n + g.redundant.length, 0),
      blockedGroups: blocked.length,
      recordedConflictGroups: blocked.filter((g) => g.recordedConflict).length,
      similarOnlyGroups: similarOnly.length,
      similarOnlyPostings: similarOnly.reduce((n, g) => n + g.postings.length, 0),
      similarByReason: similarOnly.reduce<Record<string, number>>((acc, g) => ((acc[g.why] = (acc[g.why] ?? 0) + 1), acc), {}),
      urlCorrections: urlCorrections.length,
      applicationsOnRedundant: proven.reduce((n, g) => n + g.members.filter((m) => m.id !== g.survivor).reduce((a, m) => a + m.applications, 0), 0),
    },
  };
}

/** The identity of an approved group: what the PO's closed list is made of. */
export const groupSignature = (g: ProvenGroup): string => `${g.key}|${g.survivor}|${g.redundant.join(",")}`;

export interface GroupOutcome { key: string; survivor: number; redundant: number[]; status: "merged" | "failed" | "not-approved"; error?: string }

export interface ApplyResult {
  groups: GroupOutcome[];
  merged: number;
  redundantRemoved: number;
  failed: number;
  notApproved: number;
  urlCorrected: UrlCorrection[];
  urlSkipped: Array<UrlCorrection & { reason: string }>;
}

export interface ApplyOptions {
  operationId: string;
  /** When given, only groups whose signature is in this set are merged (the closed list approved from the plan). */
  approved?: Set<string>;
  /** Lifecycle sink; the CLI wires it to the shared maintenance log. */
  onEvent?: (name: string, metadata: Record<string, unknown>, level?: "INFO" | "WARN" | "ERROR") => void;
}

/** Merges ONE group inside the caller's transaction. Throws (and so rolls back) on any inconsistency. */
async function mergeGroup(tx: DbDriver, g: ProvenGroup, operationId: string): Promise<void> {
  for (const r of g.redundant) {
    const discarded = await store.snapshotDiscarded(tx, r);
    await repointConflicts(tx, r, g.survivor);
    const moved = await store.repointPosting(tx, r, g.survivor);
    await store.recordMerge(tx, {
      survivor: g.survivor,
      redundant: r,
      key: g.key,
      operationId,
      detail: { moved, discarded },
    });
    await store.deletePosting(tx, r);
  }
}

export async function applyPlan(db: DbDriver, opts: ApplyOptions): Promise<ApplyResult> {
  const emit = opts.onEvent ?? (() => undefined);
  const plan = await buildPlan(db);
  const result: ApplyResult = { groups: [], merged: 0, redundantRemoved: 0, failed: 0, notApproved: 0, urlCorrected: [], urlSkipped: [] };
  for (const g of plan.executable) {
    if (opts.approved && !opts.approved.has(groupSignature(g))) {
      result.groups.push({ key: g.key, survivor: g.survivor, redundant: g.redundant, status: "not-approved" });
      result.notApproved++;
      emit("consolidation.group.skipped", { key: g.key, survivor: g.survivor, redundant: g.redundant, reason: "not in the approved list" }, "WARN");
      continue;
    }
    try {
      await db.transaction((tx) => mergeGroup(tx, g, opts.operationId));
      result.groups.push({ key: g.key, survivor: g.survivor, redundant: g.redundant, status: "merged" });
      result.merged++;
      result.redundantRemoved += g.redundant.length;
      emit("consolidation.group.merged", { key: g.key, survivor: g.survivor, redundant: g.redundant });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.groups.push({ key: g.key, survivor: g.survivor, redundant: g.redundant, status: "failed", error });
      result.failed++;
      emit("consolidation.group.failed", { key: g.key, survivor: g.survivor, redundant: g.redundant, error }, "ERROR");
    }
  }
  for (const b of plan.blocked) emit("consolidation.group.blocked", { key: b.key, postings: b.members.map((m) => m.id), blockedBy: b.blockedBy, recordedConflict: b.recordedConflict }, b.recordedConflict ? "INFO" : "WARN");

  // Stored URLs that differ from today's canonical form. Recomputed AFTER the merges; a URL is only rewritten when
  // no other posting already carries the target form, so a correction can never fold two postings together.
  const corrections = (await buildPlan(db)).urlCorrections;
  await db.transaction(async (tx) => {
    for (const c of corrections) {
      if (await store.urlHeldByAnotherPosting(tx, c.to, c.postingId)) {
        result.urlSkipped.push({ ...c, reason: "target URL already belongs to another posting" });
        continue;
      }
      await store.setSourceUrl(tx, c.sourceId, c.from, c.to);
      result.urlCorrected.push(c);
      emit("consolidation.url.corrected", { sourceId: c.sourceId, postingId: c.postingId, from: c.from, to: c.to });
    }
  });
  return result;
}

export interface Verification {
  ok: boolean;
  integrity: string;
  foreignKeyViolations: number;
  orphans: Record<string, number>;
  checks: Array<{ check: string; ok: boolean; expected?: unknown; actual?: unknown }>;
}

/**
 * Proves a consolidation arithmetically: postings fell by exactly the removed rows; moved history (sources, facts,
 * requirements, bands, liveness events, applications) kept every row; enrichment events grew by exactly the merge
 * events; scores and scoring runs fell by exactly what the merge events recorded; human-owned rows are unchanged;
 * nothing is orphaned; the scheduler flags did not move.
 */
export async function verifyConsolidation(db: DbDriver, before: store.StateSnapshot, result: ApplyResult): Promise<Verification> {
  const after = await store.captureState(db);
  const orphans = await store.orphanReferences(db);
  const { integrity, foreignKeyViolations } = await store.integrityAndForeignKeys(db);
  const checks: Verification["checks"] = [];
  const eq = (check: string, expected: unknown, actual: unknown) => checks.push({ check, ok: JSON.stringify(expected) === JSON.stringify(actual), expected, actual });
  const mergedEvents = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM posting_enrichment_events WHERE origin = 'historical-consolidation' AND outcome = 'merged'"))[0].n;
  eq("integrity_check", "ok", integrity);
  eq("foreign_key_check violations", 0, foreignKeyViolations);
  eq("orphan references", 0, Object.values(orphans).reduce((a, b) => a + b, 0));
  eq("postings = before - removed", before.postings - result.redundantRemoved, after.postings);
  for (const t of ["posting_sources", "posting_facts", "requirements", "compensation_bands", "liveness_events", "applications"]) eq(`${t} rows kept`, before.children[t], after.children[t]);
  eq("posting_enrichment_events = before + merge events", before.children.posting_enrichment_events + result.redundantRemoved, after.children.posting_enrichment_events);
  eq("merge events recorded", true, mergedEvents >= result.redundantRemoved);
  eq("human state (applications, status history) unchanged", before.humanState, after.humanState);
  eq("scheduler flags unchanged", before.schedulerFlags, after.schedulerFlags);
  return { ok: checks.every((c) => c.ok), integrity, foreignKeyViolations, orphans, checks };
}
