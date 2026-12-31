// src/opportunity-extraction-email.ts — the persistence side of Email Intake extraction.
// Taiga SCOPE Story #191 / Task #212, reshaped by Story #193 / Task #218, Epic #186,
// ADR-0043 arrows A1-A3, ADR-0044, ADR-0046.
//
// Extraction itself (denylist, message type, job-link filter, the 5-link cap of Issue #180,
// subject guesses) lives in the generic Gmail adapter (src/extraction-adapters/gmail-generic.ts)
// and is selected by the adapter registry. This module is the Email Intake side of what happens
// to the extracted opportunities: since Story #194 it hands each one to Posting Enrichment
// (src/link-resolution.ts resolves the link, src/posting-enrichment.ts decides the identity and
// persists) and keeps the audit lines, the legacy decision vocabulary and the sender learning.
// It must not import the collector.
import type { DbDriver } from "./db/driver.ts";
import { enrichPosting, wouldBeDuplicate, ENRICHMENT_STAGE, type PostingEnrichmentResult } from "./posting-enrichment.ts";
import { canonicalizePostingUrl } from "./posting-identity.ts";
import { classifyResolution, resolveCanonical, type LinkResolver } from "./link-resolution.ts";
import { getOrCreateCompany } from "./company-store.ts";
import { claimForExtraction, completeExtractedItem, emptyDrainSummary, extractionError, AdapterRegistry, type DrainSummary, type ExtractionInput, type ExtractionOutput } from "./opportunity-extraction.ts";
import type { IntakeError, IntakeItem } from "./intake-queue-store.ts";
import { openDriver as openPipelineDriver, pipelineDbPathFor } from "./lib/pipeline-db-path.ts";
import * as emailIntakeLogger from "../lib/email-intake-logger.ts";
import { parseEmailEnvelope } from "./email-intake-envelope.ts";
import { guessTitleFromUrl, type EmailItemContext, type EmailLinkDetail } from "./extraction-adapters/gmail-generic.ts";
// @ts-expect-error no .d.ts for this untyped .mjs lib
const { withPipelineLock } = (await import("./pipeline/lock.mjs")) as any;
const sourceRegistry: any = await import("../lib/source-registry.ts");

/** One slow write by a sibling (9 s observed) must not abort a whole run of hundreds of messages. */
const PIPELINE_LOCK_TIMEOUT_MS = 60_000;

/**
 * Persists one email candidate through Posting Enrichment, in the same locked section the scan's write
 * uses, so a scheduled scan can't interleave with a gmail-intake run. The identity decision (created /
 * merged / duplicate / ambiguous / blocked) and the structured posting model (ADR-0013: posting/source,
 * a snapshot whose payload is the source e-mail body, a facts row seeded from the subject-derived
 * company/title) are written by `enrichPosting` in ONE transaction with the posting queue.
 *
 * The source-discovery sensor stays here, best-effort and outside the transaction (it has its own
 * synchronous connection, lib/source-registry.ts): a link this email carried may reveal a company's ATS
 * board we don't have on file yet. Its failure never blocks the intake write.
 */
async function persistEmailCandidate(db: DbDriver, pipelineFile: string, url: string, company: string, title: string, source: string, emailBody: string | undefined, extra: { intakeId?: number | null; linkIndex?: number | null; resolution?: { status: string; class: "resolved" | "blocked" | "unresolved" }; location?: string; extractionMethod?: string; sourceJobId?: string } = {}): Promise<PostingEnrichmentResult> {
  return withPipelineLock(pipelineFile, async () => {
    const result = await enrichPosting(db, {
      origin: "email", url, provider: `gmail:${source}`, company, title,
      intakeId: extra.intakeId, linkIndex: extra.linkIndex, resolution: extra.resolution,
      location: extra.location || null, sourceJobId: extra.sourceJobId || null, ...(extra.extractionMethod ? { extractionMethod: extra.extractionMethod } : {}),
      snapshot: { contentType: "text/plain", sourceMethod: "email", payload: emailBody ?? null, captureStatus: emailBody ? "success" : "partial" },
    });
    if (result.inserted && company) {
      try {
        const detected = await sourceRegistry.detectProviderForUrl(url);
        const companyId = await getOrCreateCompany(db, company);
        if (companyId && detected) {
          await sourceRegistry.upsertSourceAsync(db, {
            companyId,
            provider: detected.providerId,
            boardIdentifier: detected.endpoint || null,
            endpoint: detected.endpoint || null,
            careersUrl: url,
            discoveryMethod: "gmail",
            discoverySignal: "gmail-link",
            discoveryEvidence: url,
          });
        }
      } catch {
        // non-fatal — discovery is opportunistic
      }
    }
    return result;
  }, { timeoutMs: PIPELINE_LOCK_TIMEOUT_MS });
}

/** Inserts one candidate; true when a new posting landed (the legacy `imported`). */
export async function appendPending(pipelineFile: string, url: string, company: string, title: string, source: string, emailBody?: string): Promise<boolean> {
  const db = await openPipelineDriver(pipelineDbPathFor(pipelineFile));
  try {
    return (await persistEmailCandidate(db, pipelineFile, url, company, title, source, emailBody)).inserted;
  } finally {
    await db.close();
  }
}

/** Dry-run existence check (no write): is this URL already known as a posting source? */
export async function canonicalUrlIsDuplicate(pipelineFile: string, canonicalUrl: string): Promise<boolean> {
  const db = await openPipelineDriver(pipelineDbPathFor(pipelineFile));
  try {
    return await wouldBeDuplicate(db, canonicalUrl);
  } finally {
    await db.close();
  }
}


// ---------------------------------------------------------------------------
// Consumer of the extracted opportunities of one email item.
// ---------------------------------------------------------------------------

export interface ExtractionStats {
  rejected_lifecycle: number;
  no_job_link: number;
  unresolved: number;
  duplicate: number;
  imported: number;
  /** Opportunities whose strong identity signals disagree: nothing was merged or written (Story #194). */
  ambiguous?: number;
  /** Opportunities whose link answered 401/403/429, a login wall or a captcha: imported as stubs, retried (Story #194). */
  blocked?: number;
}

export interface EmailExtractionOptions {
  runId: string;
  dryRun: boolean;
  pipelineFile: string;
  /** The run's connection, used by every write; set by drainEmailQueue (a dry run writes nothing). */
  db?: DbDriver;
  /** Selects the extraction adapter of each item (the generic Gmail adapter, plus any specific one). */
  registry: AdapterRegistry;
  /** Link resolution is Posting Enrichment's duty; injected so tests resolve links without a network. */
  resolveLink?: LinkResolver;
  resolveTimeoutMs?: number;
  /** Appends one line to the audit trail (gmail-intake-audit-YYYY-MM-DD.jsonl). */
  audit: (entry: Record<string, unknown>) => void;
  /** Wraps a failing dependency so the run reports it with its failure class. */
  dependency: <T>(name: string, fn: () => T | Promise<T>) => Promise<T>;
  stats: ExtractionStats;
  learnedSenders: Record<string, { count_seen: number; count_imported: number; first_seen: string; last_seen: string }>;
}

/** What Enrichment found while consuming one item, so the item can end `partial`/`retry` honestly. */
export interface EmailItemEnrichment {
  unresolved: number;
  blocked: number;
  ambiguous: number;
}

const bump = (stats: ExtractionStats, key: "ambiguous" | "blocked") => { stats[key] = (stats[key] ?? 0) + 1; };

/** Resolves, enriches and audits each extracted opportunity of one email item, in link order. */
export async function consumeEmailOutput(item: ExtractionInput & { intakeId?: number }, output: ExtractionOutput<EmailLinkDetail, EmailItemContext>, opts: EmailExtractionOptions): Promise<EmailItemEnrichment> {
  const env = parseEmailEnvelope(item);
  const { messageId: msgId, subject, from: fromHeader, date: dateHeader, labelIds, bodyText } = env;
  const { stats, runId, audit } = opts;
  const source = item.providerHint ?? "unknown";
  const found: EmailItemEnrichment = { unresolved: 0, blocked: 0, ambiguous: 0 };

  if (output.rejection) {
    const { decision, detail } = output.rejection;
    if (decision === "rejected_lifecycle_correspondence") {
      stats.rejected_lifecycle++;
      audit({ ts: new Date().toISOString(), id: msgId, date: dateHeader, from: fromHeader, subject, labels: labelIds, decision, ...detail });
    } else {
      stats.no_job_link++;
      audit({ ts: new Date().toISOString(), id: msgId, date: dateHeader, from: fromHeader, subject, labels: labelIds, message_type: output.context?.messageType, decision });
    }
    return found;
  }

  const resolveLink = opts.resolveLink ?? resolveCanonical;
  let importedAny = false;
  for (const opp of output.opportunities) {
    // A tracking/gate link (Koch Davis captcha, MyJobHelper click chain) is kept as collected and never requested:
    // fetching it proves nothing about the posting and would register clicks for the recipient (Story #270).
    const [finalUrl, resolveStatus] = opp.detail.resolveLink === false ? [opp.link, "skipped:tracking_link"] as [string, string] : await resolveLink(opp.link, opts.resolveTimeoutMs ?? 8000);
    const resolution = { status: resolveStatus, class: opp.detail.resolveLink === false ? ("resolved" as const) : classifyResolution(finalUrl, resolveStatus) };
    const canonicalUrl = canonicalizePostingUrl(finalUrl);
    const company = opp.company.value;
    // The URL-slug title fallback needs the resolved URL, so it is completed here (heuristic, as before).
    const slugTitle = opp.title.reliability === "absent" ? guessTitleFromUrl(finalUrl) || guessTitleFromUrl(opp.link) : "";
    const title = slugTitle || opp.title.value;
    // ADR-0013 / Issue #244: `verbatim` only when every value present was copied from the e-mail; a subject or
    // URL-slug guess is named as the heuristic it is.
    const location = opp.detail.location?.value ?? "";
    const guessed = Boolean(slugTitle) || [opp.company, opp.title, opp.detail.location].some((f) => f && f.value && f.reliability === "heuristic");
    const persistExtra = { location, extractionMethod: guessed ? "heuristic" : "verbatim", sourceJobId: opp.detail.identityKey };

    let decision: string;
    let enrichment: string | undefined;
    if (resolveStatus.startsWith("unresolved")) {
      stats.unresolved++;
      found.unresolved++;
      decision = "rejected_unresolved";
      if (!opts.dryRun) {
        const r = await opts.dependency("pipeline write (PostgreSQL)", () => persistEmailCandidate(opts.db!, opts.pipelineFile, canonicalUrl, company, title, source, bodyText, { intakeId: item.intakeId, linkIndex: opp.linkIndex, resolution, ...persistExtra }));
        enrichment = r.outcome;
      }
    } else if (opts.dryRun) {
      // Dry-run: check existence without writing (DB stays the sole dedup authority even in preview mode).
      decision = (await canonicalUrlIsDuplicate(opts.pipelineFile, canonicalUrl)) ? "duplicate" : "would_import";
      if (decision === "duplicate") stats.duplicate++; else { stats.imported++; importedAny = true; }
    } else {
      const r = await opts.dependency("pipeline write (PostgreSQL)", () => persistEmailCandidate(opts.db!, opts.pipelineFile, canonicalUrl, company, title, source, bodyText, { intakeId: item.intakeId, linkIndex: opp.linkIndex, resolution, ...persistExtra }));
      enrichment = r.outcome;
      if (r.inserted) {
        decision = "imported";
        stats.imported++;
        importedAny = true;
        if (r.outcome === "blocked") { found.blocked++; bump(stats, "blocked"); }
      } else if (r.outcome === "ambiguous") {
        decision = "ambiguous";
        found.ambiguous++;
        bump(stats, "ambiguous");
      } else {
        decision = "duplicate";
        stats.duplicate++;
      }
    }

    audit({
      ts: new Date().toISOString(), id: msgId, date: dateHeader,
      from: fromHeader, subject, source, labels: labelIds,
      message_type: output.context?.messageType,
      raw_url: opp.link, resolved_url: finalUrl, canonical_url: canonicalUrl, resolve_status: resolveStatus,
      company, title, decision,
      ...(enrichment && enrichment !== "created" && enrichment !== "duplicate" ? { enrichment } : {}),
    });
    const structuredMeta = { messageId: msgId, subject: emailIntakeLogger.sanitizeSubject(subject), sender: emailIntakeLogger.maskSender(fromHeader), company, title, decision };
    emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "dedup.result", message: `Dedup decision: ${decision}`, metadata: structuredMeta });
    if (decision === "imported") {
      emailIntakeLogger.logEvent({ runId, level: "INFO", step: "application.created", message: "New candidate added to pipeline", metadata: structuredMeta });
    } else if (decision === "would_import") {
      emailIntakeLogger.logEvent({ runId, level: "INFO", step: "application.created", message: "Would add candidate (dry-run)", metadata: structuredMeta });
    } else {
      emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "application.skipped", message: `Skipped: ${decision}`, metadata: structuredMeta });
    }
    // Paces outbound link requests; a tracking link is never requested, so there is nothing to pace.
    if (opp.detail.resolveLink !== false) await new Promise((r) => setTimeout(r, 200));
  }
  emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "message.process.result", message: "Message processed", metadata: { messageId: msgId, jobLinksFound: output.context?.jobLinksFound ?? output.opportunities.length, importedAny } });

  const domain = env.senderDomain;
  if (domain && !opts.dryRun) {
    const entry = opts.learnedSenders[domain] ?? { count_seen: 0, count_imported: 0, first_seen: dateHeader, last_seen: dateHeader };
    entry.count_seen++;
    // Messages are not processed in date order: compare instants. An unparseable stored bound is replaced.
    const seenAt = Date.parse(dateHeader);
    if (!Number.isNaN(seenAt)) {
      if (!(Date.parse(entry.first_seen) <= seenAt)) entry.first_seen = dateHeader;
      if (!(Date.parse(entry.last_seen) >= seenAt)) entry.last_seen = dateHeader;
    }
    if (importedAny) entry.count_imported++;
    opts.learnedSenders[domain] = entry;
  }
  return found;
}

/** Dry-run: extract and consume one not-yet-stored item; nothing touches the queue. */
export async function previewEmailItem(item: ExtractionInput, opts: EmailExtractionOptions): Promise<void> {
  await consumeEmailOutput(item, await opts.registry.extract(item), opts);
}

/** Lease for one claim: generous, a message resolves at most a few links of a few seconds each. */
const BRIDGE_LEASE_MS = 30 * 60_000;

/**
 * How the item ends once Enrichment has looked at every opportunity. A blocked link (401/403/429, login
 * wall, captcha) goes to `retry`: the candidate is already persisted as a stub, the queue re-extracts the
 * item after its backoff and the stub is upgraded in place when the link resolves (and the queue closes the
 * item `failed` once its attempts are spent). Otherwise the legacy ending applies: `partial` for the cap or
 * for unresolved links, `success` for the rest. An ambiguous opportunity is `partial`, never silent.
 */
export function endItem(output: ExtractionOutput<EmailLinkDetail, EmailItemContext>, found: EmailItemEnrichment): { kind: "extracted"; output: ExtractionOutput<EmailLinkDetail, EmailItemContext> } | { kind: "retry"; error: IntakeError } {
  const total = output.opportunities.length;
  if (found.blocked > 0) {
    return { kind: "retry", error: { class: "link_blocked", retryable: true, stage: ENRICHMENT_STAGE, message: `${found.blocked} of ${total} links answered 401/403/429, a login wall or a captcha; the candidates are kept as blocked stubs and the item is retried (a blocked answer never proves identity)` } };
  }
  let error = output.error;
  if (!error && found.unresolved > 0) {
    error = { class: "link_unresolved", retryable: false, stage: ENRICHMENT_STAGE, message: `${found.unresolved} of ${output.context?.jobLinksFound ?? total} job links could not be resolved` };
  }
  if (!error && found.ambiguous > 0) {
    error = { class: "identity_ambiguous", retryable: false, stage: ENRICHMENT_STAGE, message: `${found.ambiguous} of ${total} opportunities match two different postings; nothing was merged (see posting_enrichment_events)` };
  }
  return { kind: "extracted", output: error ? { ...output, status: "partial", extractionStatus: "partial", error } : output };
}

/** Failures of the connection or of the write lock that a later attempt is expected to pass. */
const TRANSIENT_DB_ERROR = /connection terminated|connection timeout|timeout exceeded when trying to connect|pipeline lock timeout|ECONNRESET/i;

/**
 * Claims the pending/due email items one per worker, so a run never holds a lease on work it is not doing,
 * extracts each through the adapter registry, enriches it and records the outcome. A failed item goes to
 * `retry` (backoff in the queue contract). A transient database error leaves the run going; any other error,
 * or a database that cannot even record the retry, stops the workers and fails the run.
 */
export async function drainEmailQueue(db: DbDriver, opts: EmailExtractionOptions, concurrency: number): Promise<DrainSummary> {
  const owner = `email-extraction:${opts.runId}`;
  const run = { ...opts, db };
  const summary = emptyDrainSummary(0);
  let failure: { error: unknown } | undefined;

  const processItem = async (item: IntakeItem) => {
    try {
      const output: ExtractionOutput<EmailLinkDetail, EmailItemContext> = await run.registry.extract(item);
      await completeExtractedItem(db, summary, item, owner, endItem(output, await consumeEmailOutput(item, output, run)));
    } catch (e: unknown) {
      await completeExtractedItem(db, summary, item, owner, { kind: "retry", error: extractionError(e, true) });
      if (!TRANSIENT_DB_ERROR.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  };
  const worker = async () => {
    try {
      while (!failure) {
        const [item] = await claimForExtraction(db, { owner, sourceKind: "email", leaseMs: BRIDGE_LEASE_MS, limit: 1 });
        if (!item) return;
        summary.claimed++;
        await processItem(item);
      }
    } catch (error: unknown) {
      failure ??= { error };
    }
  };

  // Every worker settles before the run ends, so no item is left claimed behind a closed connection.
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  if (failure) throw failure.error;
  return summary;
}
