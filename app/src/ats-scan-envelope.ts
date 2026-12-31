// src/ats-scan-envelope.ts — the intake envelope ATS Source Scan hands to the Unified Intake
// Queue (ADR-0043 arrow A2, ADR-0044). Taiga SCOPE Story #192. One envelope per scanned
// source per run: the jobs exactly as the provider returned them (before any filter), so the
// filters stay Opportunity Extraction's job and every run re-evaluates what it fetched,
// as the inline scan always did. Shared by the collector and the extraction side; neither
// imports the other.
import type { NewIntakeItem } from "./intake-queue-store.ts";

export const ATS_COLLECTOR = "ats-source-scan@1";
export const ATS_ENVELOPE_CONTENT_TYPE = "application/vnd.scope.ats-source-scan+json";

export interface AtsEnvelopePayload<TJob = unknown> {
  runId: string;
  /** Label the scan stamps on offers of this source (`greenhouse-api`, `local-parser`). */
  sourceName: string;
  providerId: string;
  /** The portal entry that was scanned; `name` is the company or board. */
  target: { name: string; isBoard: boolean; careersUrl: string | null; sourceRegistryId: number | null };
  fetchedAt: string;
  jobs: TJob[];
}

export function buildAtsQueueItem<TJob>(payload: AtsEnvelopePayload<TJob>, targetIndex: number): NewIntakeItem {
  return {
    sourceKind: "ats",
    originRef: `${payload.runId}/${targetIndex}/${payload.target.name}`,
    providerHint: payload.providerId,
    collector: ATS_COLLECTOR,
    originTimestamp: payload.fetchedAt,
    contentType: ATS_ENVELOPE_CONTENT_TYPE,
    payload: JSON.stringify(payload),
  };
}

export function parseAtsEnvelope<TJob = unknown>(item: { payload?: string | null; contentType: string }): AtsEnvelopePayload<TJob> {
  if (item.contentType !== ATS_ENVELOPE_CONTENT_TYPE) throw new Error(`unexpected ATS envelope content type: ${item.contentType}`);
  if (item.payload == null) throw new Error("ATS envelope has no inline payload");
  return JSON.parse(item.payload) as AtsEnvelopePayload<TJob>;
}
