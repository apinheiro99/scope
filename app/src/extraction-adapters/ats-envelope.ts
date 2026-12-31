// src/extraction-adapters/ats-envelope.ts — the Opportunity Extraction adapter for ATS Source Scan
// envelopes (kind `ats`). Taiga SCOPE Story #193 / Task #219, Epic #186, ADR-0046.
//
// The ATS providers (the 76 + families) stay as they are: ATS Source Scan fetched and parsed with
// them and handed their jobs, unfiltered, in the envelope. This adapter wraps that provider output
// by selective interface adaptation: one opportunity per job, in the order the provider returned
// them, each carrying the provider's full job record untouched in `detail.job`, so the legacy filter
// chain (still in scan.ts, final home an open PO decision) sees exactly what the provider produced.
// A provider-specific adapter can later be registered ahead of this generic one (`providers`).
import { parseAtsEnvelope, type AtsEnvelopePayload } from "../ats-scan-envelope.ts";
import type { ExtractedField, ExtractedOpportunity, ExtractionAdapter, ExtractionInput, ExtractionOutput } from "../opportunity-extraction.ts";

export const ATS_ENVELOPE_ADAPTER_ID = "ats-envelope@1";

export interface AtsJobDetail<TJob = unknown> {
  job: TJob;
}

export interface AtsItemContext {
  runId: string;
  sourceName: string;
  target: AtsEnvelopePayload["target"];
}

/** Provider APIs return the fields as published; the local HTML parser guesses them from markup. */
function fieldOf(job: unknown, key: "title" | "company", sourceName: string): ExtractedField {
  const raw = (job as Record<string, unknown> | null)?.[key];
  const value = typeof raw === "string" ? raw : "";
  if (!value) return { value: "", reliability: "absent", source: "none" };
  return { value, reliability: sourceName === "local-parser" ? "heuristic" : "verbatim", source: sourceName };
}

export function createAtsEnvelopeAdapter<TJob = unknown>(): ExtractionAdapter<AtsJobDetail<TJob>, AtsItemContext> {
  return {
    id: ATS_ENVELOPE_ADAPTER_ID,
    sourceKind: "ats",
    async extract(input: ExtractionInput): Promise<ExtractionOutput<AtsJobDetail<TJob>, AtsItemContext>> {
      const env = parseAtsEnvelope<TJob>(input);
      const opportunities: ExtractedOpportunity<AtsJobDetail<TJob>>[] = env.jobs.map((job, linkIndex) => ({
        linkIndex,
        link: String((job as Record<string, unknown> | null)?.url ?? ""),
        company: fieldOf(job, "company", env.sourceName),
        title: fieldOf(job, "title", env.sourceName),
        detail: { job },
      }));
      return {
        adapterId: ATS_ENVELOPE_ADAPTER_ID,
        opportunities,
        status: "success",
        extractionStatus: "ok",
        context: { runId: env.runId, sourceName: env.sourceName, target: env.target },
      };
    },
  };
}
