// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/retrieval-self-audit.ts — the retrieval flow checks its own results and puts right what it can (Taiga Story #453).
//
// Two self-corrections, both bounded and both going through the ONE queue of ADR-0062 (nothing here fetches, paces, retries
// or deletes by itself):
//  1. Rules version. When the retrieval rules change (code ships a new RETRIEVAL_RULES_VERSION), everyone is evaluated again:
//     terminal UNVERIFIABLE records and verified postings alike go back through the queue once, so no posting keeps a
//     verdict taken by a rule that no longer exists.
//  2. Quality invariants. A verified posting whose stored description is missing, flat, markup, or page chrome is sent for
//     a fresh extraction, at most twice per posting, so a bad description is never left for a person to find.
// Every run logs what it saw, so the counters are readable without anybody looking at individual postings.
import type { DbDriver } from "./db/driver.ts";
import { looksLikeHtml } from "./description-text.ts";
import { meaningfulLength } from "./retrieval-page-fields.ts";
import { providerLaneKey } from "./retrieval-retry-worker.ts";
import { registerRetry, retryNow } from "./retrieval-retry-store.ts";

/** Bump when a change to retrieval rules (ladder, guard stages, extraction, decisions) can change a verdict. */
export const RETRIEVAL_RULES_VERSION = "2026-10-13.8";
const VERSION_KEY = "retrieval_rules_version_applied";
export const RULES_RECHECK_REASON = "rules_recheck";
// Re-extractions allowed per posting under one rules version: a page that never gives a description is not retried forever.
const MAX_EXTRACTIONS = 2;
const QUALITY_BATCH = 200;

// Only phrases of a site menu, never of a job text (a real description can mention a privacy policy).
const CHROME = /skip to main content|sign out|my applications|account security|sign in|careers? home/i;

/** Why a stored description is not good enough, or null when it is. Pure. */
export function descriptionProblem(description: string | null | undefined): string | null {
  if (!description) return "missing";
  const text = description.trim();
  if (meaningfulLength(text) < 200) return "too_short";
  if (looksLikeHtml(text)) return "markup";
  if (text.length > 300 && !text.includes("\n")) return "flat";
  if (meaningfulLength(text) / text.length < 0.45) return "mostly_noise";
  if (new Set((text.slice(0, 1500).match(new RegExp(CHROME.source, "gi")) ?? []).map((m) => m.toLowerCase())).size >= 2) return "page_chrome";
  return null;
}

/** The rules version the database says is in force, or null before the first audit. */
export async function rulesVersionApplied(db: DbDriver): Promise<string | null> {
  return (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [VERSION_KEY]))[0]?.value ?? null;
}

export interface SelfAuditResult {
  rulesVersion: string;
  rulesRequeued: number;
  /** Verified postings sent back through the queue because the rules changed. */
  verifiedRequeued: number;
  qualityChecked: number;
  qualityRequeued: number;
  problems: Record<string, number>;
}

export async function runSelfAudit(db: DbDriver, now: string): Promise<SelfAuditResult> {
  const out: SelfAuditResult = { rulesVersion: RETRIEVAL_RULES_VERSION, rulesRequeued: 0, verifiedRequeued: 0, qualityChecked: 0, qualityRequeued: 0, problems: {} };

  // 1. rules version: everyone is evaluated again under the new rules. Verified postings go back through the queue too (they
  //    leave the Inbox until the current rules verify them again), so the Inbox only ever shows what passed the rules in force.
  const applied = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [VERSION_KEY]))[0]?.value ?? null;
  if (applied !== RETRIEVAL_RULES_VERSION) {
    if (applied !== null) {
      const terminal = (await db.query<{ id: number }>(
        "SELECT posting_id AS id FROM retrieval_retries WHERE status = 'unverifiable' AND COALESCE(reason, '') <> 'stored_title_unusable'",
      )).map((r) => r.id);
      out.rulesRequeued = (await retryNow(db, terminal, now)).length;
      const verified = await db.query<{ id: number; u: string }>(
        `SELECT p.id, ps.canonical_url AS u FROM postings p JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
          WHERE p.queue_state = 'pending' AND ps.canonical_url IS NOT NULL
            AND EXISTS (SELECT 1 FROM liveness_events l WHERE l.posting_id = p.id AND l.code = 'retrieval_verified')
            AND NOT EXISTS (SELECT 1 FROM retrieval_retries r WHERE r.posting_id = p.id)`,
      );
      await db.transaction(async (tx) => {
        for (const v of verified) {
          const res = await registerRetry(tx, { postingId: v.id, provider: providerLaneKey(v.u), failureClass: "reprocess", reason: RULES_RECHECK_REASON, now });
          if (res.created) out.verifiedRequeued++;
        }
      });
    }
    await db.exec(
      "INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      [VERSION_KEY, RETRIEVAL_RULES_VERSION, now],
    );
  }

  // 2. quality invariants on verified postings that are not in the queue
  const epoch = (await db.query<{ updated_at: string }>("SELECT updated_at FROM runtime_settings WHERE key = ?", [VERSION_KEY]))[0]?.updated_at ?? now;
  const rows = await db.query<{ id: number; u: string | null; d: string | null; extractions: number }>(
    `SELECT p.id, ps.canonical_url AS u,
            (SELECT f.description FROM posting_facts f WHERE f.posting_id = p.id AND f.description IS NOT NULL
              ORDER BY f.extracted_at DESC, f.id DESC LIMIT 1) AS d,
            (SELECT COUNT(*) FROM posting_snapshots s JOIN posting_sources x ON x.id = s.posting_source_id
              WHERE x.posting_id = p.id AND s.source_method LIKE 'retrieval-retry%' AND s.captured_at >= ?) AS extractions
       FROM postings p JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
      WHERE p.queue_state = 'pending'
        AND EXISTS (SELECT 1 FROM liveness_events l WHERE l.posting_id = p.id AND l.code = 'retrieval_verified')
        AND NOT EXISTS (SELECT 1 FROM retrieval_retries r WHERE r.posting_id = p.id)`,
    [epoch],
  );
  out.qualityChecked = rows.length;
  let budget = QUALITY_BATCH;
  for (const r of rows) {
    const problem = descriptionProblem(r.d);
    if (!problem) continue;
    out.problems[problem] = (out.problems[problem] ?? 0) + 1;
    if (budget <= 0 || r.extractions >= MAX_EXTRACTIONS || !r.u) continue;
    const res = await registerRetry(db, { postingId: r.id, provider: providerLaneKey(r.u), failureClass: "reprocess", reason: "description_reextract", now });
    if (res.created) { out.qualityRequeued++; budget--; }
  }
  return out;
}
