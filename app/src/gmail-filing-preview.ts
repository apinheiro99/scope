// src/gmail-filing-preview.ts — dry run of the Gmail filing: how many finished e-mails would get each label.
// Reads the database only (no Gmail call, no write) and prints counts, never message data.
import path from "node:path";
import { loadLearnedSendersAsync } from "../lib/gmail-intake-store.ts";
import { parseEmailEnvelope } from "./email-intake-envelope.ts";
import { FILING_LABELS, filingLabelOf } from "./gmail-filing.ts";
import { graduatedDomains, loadConfig } from "./gmail-intake.ts";
import { listUnfiledEmailItems } from "./intake-queue-store.ts";
import { openDriver, pipelineDbPathFor } from "./lib/pipeline-db-path.ts";

const cfg = loadConfig(path.join(import.meta.dirname, "..", "config", "gmail-intake.yml"));
const db = await openDriver(pipelineDbPathFor(cfg.pipelineFile));
try {
  const learned = graduatedDomains(await loadLearnedSendersAsync(db), cfg.learnedSenderThreshold);
  const policy = { denylistKeywords: cfg.denylistKeywords, alertDomains: new Set([...cfg.senderAllowlistDomains, ...learned]) };
  const counts: Record<string, number> = Object.fromEntries([...Object.values(FILING_LABELS), "left alone"].map((l) => [l, 0]));
  const payloadCleared = { "with job": 0, "no job": 0 };
  const [{ present }] = await db.query<{ present: boolean }>("SELECT to_regclass('gmail_filed_messages') IS NOT NULL AS present");
  for (const item of await listUnfiledEmailItems(db, Number.MAX_SAFE_INTEGER, !present)) {
    if (item.payload === null) payloadCleared[item.extractionStatus === "unrecognized" ? "no job" : "with job"]++;
    else counts[filingLabelOf(item.extractionStatus, parseEmailEnvelope(item), policy) ?? "left alone"]++;
  }
  console.log(JSON.stringify({ toFile: counts, decidedWhenReadAgainFromGmail: payloadCleared }, null, 2));
} finally {
  await db.close();
}
