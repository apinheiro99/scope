// src/opportunity-extraction.ts — Opportunity Extraction (ADR-0043 arrow A3), the stage that turns
// ONE queue item into zero or N opportunities without knowing which collector produced it.
// Taiga SCOPE Story #193 / Task #218, Epic #186, ADR-0046.
//
// - Output contract: an item yields zero/N `ExtractedOpportunity`, each tied to the item by its link
//   position (`intakeId` + `linkIndex`) and carrying per-field reliability, so a guessed value is never
//   presented as a collected one.
// - Dispatch: an adapter is selected by source kind and then by provider/sender hint; a specific
//   adapter registered for a provider wins over the generic adapter of its kind.
// - Queue consumption: claim (ADR-0044 lease), extract, then record the per-entry outcome
//   (success/partial/failed/retry) in a summary. What happens to the opportunities (resolution,
//   dedup, persistence) is the consumer's business and stays outside this module (Story #194).
import type { DbDriver } from "./db/driver.ts";
import {
  claimIntakeItems, completeIntakeItem,
  type IntakeError, type IntakeExtractionStatus, type IntakeItem, type IntakeSourceKind,
} from "./intake-queue-store.ts";

export const EXTRACTION_STAGE = "opportunity-extraction";

/** How far a value can be trusted: `verbatim` was collected as is, `heuristic` was guessed, `absent` is empty. */
export type Reliability = "verbatim" | "heuristic" | "absent";

export interface ExtractedField {
  value: string;
  reliability: Reliability;
  /** Where the value came from (`subject`, `url-slug`, `provider-api`, `local-parser`, ...). */
  source: string;
}

export interface ExtractedOpportunity<TDetail = unknown> {
  /** Position of the link/job inside its item; with the item's intakeId it identifies the opportunity. */
  linkIndex: number;
  /** The link as collected (before any resolution). */
  link: string;
  company: ExtractedField;
  title: ExtractedField;
  /** Adapter-specific facts the consumer needs (resolved URL, the provider's full job record). */
  detail: TDetail;
}

export interface ExtractionOutput<TDetail = unknown, TContext = unknown> {
  adapterId: string;
  opportunities: ExtractedOpportunity<TDetail>[];
  /** Terminal status of the item: `partial` when the adapter could not use everything the payload held. */
  status: "success" | "partial";
  extractionStatus: IntakeExtractionStatus;
  error?: IntakeError;
  /** Why the item produced no opportunity at all (adapter vocabulary, audited by the consumer). */
  rejection?: { decision: string; detail?: Record<string, unknown> };
  /** Item-level facts the consumer needs for its audit trail. */
  context?: TContext;
}

/** The part of a queue item an adapter reads; both a stored item and a not-yet-stored one satisfy it. */
export interface ExtractionInput {
  sourceKind: IntakeSourceKind;
  originRef: string;
  providerHint?: string | null;
  contentType: string;
  payload?: string | null;
}

export interface ExtractionAdapter<TDetail = unknown, TContext = unknown> {
  id: string;
  sourceKind: IntakeSourceKind;
  /** Provider/sender hints this adapter is specific to. Omitted = the generic adapter of its kind. */
  providers?: string[];
  extract(input: ExtractionInput): Promise<ExtractionOutput<TDetail, TContext>>;
}

export class NoAdapterError extends Error {
  constructor(input: ExtractionInput) {
    super(`no extraction adapter for ${input.sourceKind} item ${input.originRef} (provider ${input.providerHint ?? "none"})`);
  }
}

export class AdapterRegistry {
  private readonly adapters: ExtractionAdapter<any, any>[] = [];

  register(adapter: ExtractionAdapter<any, any>): this {
    if (this.adapters.some((a) => a.id === adapter.id)) throw new Error(`extraction adapter ${adapter.id} is already registered`);
    this.adapters.push(adapter);
    return this;
  }

  /** The provider-specific adapter when one claims the hint, else the generic adapter of the kind. */
  select(input: ExtractionInput): ExtractionAdapter<any, any> {
    const hint = input.providerHint?.toLowerCase();
    const ofKind = this.adapters.filter((a) => a.sourceKind === input.sourceKind);
    const specific = hint ? ofKind.find((a) => a.providers?.some((p) => p.toLowerCase() === hint)) : undefined;
    const chosen = specific ?? ofKind.find((a) => !a.providers);
    if (!chosen) throw new NoAdapterError(input);
    return chosen;
  }

  async extract(input: ExtractionInput): Promise<ExtractionOutput<any, any>> {
    return this.select(input).extract(input);
  }
}

// ---------------------------------------------------------------------------
// Queue consumption: per-entry outcome and summary.
// ---------------------------------------------------------------------------

export interface DrainSummary {
  claimed: number;
  success: number;
  partial: number;
  failed: number;
  retry: number;
  /** Items whose lease was lost to another worker (result discarded, nothing written). */
  leaseLost: number;
  /** Opportunities extracted across the completed items. */
  opportunities: number;
  /** Items per adapter id, so a dispatch change is visible. */
  byAdapter: Record<string, number>;
}

export function emptyDrainSummary(claimed = 0): DrainSummary {
  return { claimed, success: 0, partial: 0, failed: 0, retry: 0, leaseLost: 0, opportunities: 0, byAdapter: {} };
}

export type ItemOutcome =
  | { kind: "extracted"; output: ExtractionOutput<any, any> }
  | { kind: "failed"; error: IntakeError }
  | { kind: "retry"; error: IntakeError };

export function extractionError(e: unknown, retryable: boolean): IntakeError {
  return { class: "extraction_error", retryable, message: e instanceof Error ? e.message : String(e), stage: EXTRACTION_STAGE };
}

/** Records one item's outcome through the guarded completion and counts it in the summary. */
export async function completeExtractedItem(db: DbDriver, summary: DrainSummary, item: Pick<IntakeItem, "intakeId">, owner: string, outcome: ItemOutcome): Promise<void> {
  const stored =
    outcome.kind === "extracted"
      ? await completeIntakeItem(db, item.intakeId, owner, { status: outcome.output.status, extractionStatus: outcome.output.extractionStatus, error: outcome.output.error })
      : await completeIntakeItem(db, item.intakeId, owner, { status: outcome.kind, error: outcome.error });
  if (stored === null) {
    summary.leaseLost++;
    return;
  }
  if (outcome.kind === "extracted") {
    summary.opportunities += outcome.output.opportunities.length;
    summary.byAdapter[outcome.output.adapterId] = (summary.byAdapter[outcome.output.adapterId] ?? 0) + 1;
  }
  summary[stored === "success" || stored === "partial" || stored === "failed" || stored === "retry" ? stored : "failed"]++;
}

export interface ClaimForExtraction {
  owner: string;
  sourceKind: IntakeSourceKind;
  leaseMs: number;
  /** Restrict the claim to the items one run collected (see the ATS consumer). */
  originRefPrefix?: string;
  /** Claim at most this many; by default everything due. */
  limit?: number;
}

export function claimForExtraction(db: DbDriver, opts: ClaimForExtraction): Promise<IntakeItem[]> {
  return claimIntakeItems(db, { ...opts, limit: opts.limit ?? 100_000 });
}
