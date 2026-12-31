// src/opportunity-extraction-ats.ts — the queue-consumer wiring of ATS Source Scan envelopes
// (ADR-0043 arrow A3 for kind `ats`, ADR-0044). Taiga SCOPE Story #192, reshaped by Story #193 /
// Task #219 and Issue #242, ADR-0045, ADR-0046.
//
// The extraction itself is the shared adapter dispatch (src/opportunity-extraction.ts with the
// ats-envelope adapter); the filter chain stays in scan.ts, where the final home of the filters is
// an open Product Owner decision. This module only owns what is specific to a scan run:
//  - a run claims ONLY the envelopes it collected (Issue #242): persisted work is never
//    reinterpreted under the flags and configuration of a later run;
//  - envelopes a crashed run left behind are explicitly closed as `failed` (class
//    `superseded_run`, payload kept), not extracted: every scan re-fetches its sources, so the next
//    fetch re-collects them under its own semantics;
//  - unlike Email Intake, the scan writes its opportunities after ALL items are extracted
//    (liveness verification and the run summary need the whole set), so items are completed only
//    after that write phase: a crash in between leaves them `running` and the lease returns them
//    to `retry`, where the next run's sweep closes them.
import type { DbDriver } from "./db/driver.ts";
import { failStrandedIntakeItems, type IntakeError, type IntakeItem } from "./intake-queue-store.ts";
import { claimForExtraction, completeExtractedItem, emptyDrainSummary, extractionError, EXTRACTION_STAGE, type DrainSummary, type ExtractionOutput } from "./opportunity-extraction.ts";

/** Generous lease: it covers the optional sequential Playwright verification of every new offer. */
export const ATS_BRIDGE_LEASE_MS = 4 * 60 * 60_000;

export interface AtsDrain {
  owner: string;
  items: IntakeItem[];
  /** Envelopes of other runs closed as `failed` by this claim (Issue #242). */
  supersededClosed: number;
}

/** Collector convention (src/ats-scan-envelope.ts): `origin_ref` = `<runId>/<target index>/<source name>`. */
const runPrefix = (runId: string) => `${runId}/`;

export async function claimAtsItems(db: DbDriver, runId: string, now: Date = new Date()): Promise<AtsDrain> {
  const owner = `ats-extraction:${runId}`;
  const items = await claimForExtraction(db, { owner, sourceKind: "ats", leaseMs: ATS_BRIDGE_LEASE_MS, originRefPrefix: runPrefix(runId) });
  // After the claim, which also returns expired leases to retry. An item younger than a lease may
  // belong to a run that is still alive, so only older ones are closed.
  const error: IntakeError = {
    class: "superseded_run", retryable: false, stage: EXTRACTION_STAGE,
    message: `envelope collected by an earlier scan run that never completed it; not reinterpreted under run ${runId}'s flags and configuration (Issue #242), the sources are re-fetched by every scan`,
  };
  const supersededClosed = await failStrandedIntakeItems(db, { sourceKind: "ats", excludeOriginRefPrefix: runPrefix(runId), collectedBefore: new Date(now.getTime() - ATS_BRIDGE_LEASE_MS), error, now });
  return { owner, items, supersededClosed };
}

export interface AtsCompletion {
  intakeId: number;
  output?: ExtractionOutput;
  /** Set when the extraction or the filter chain of this envelope threw: the item ends `failed`. */
  error?: string;
}

/** Completes the run's items after the offers are persisted; one summary for the run. */
export async function completeAtsItems(db: DbDriver, owner: string, completions: AtsCompletion[]): Promise<DrainSummary> {
  const summary = emptyDrainSummary(completions.length);
  for (const c of completions) {
    if (c.error !== undefined) await completeExtractedItem(db, summary, c, owner, { kind: "failed", error: extractionError(new Error(c.error), false) });
    else if (c.output) await completeExtractedItem(db, summary, c, owner, { kind: "extracted", output: c.output });
  }
  return summary;
}
