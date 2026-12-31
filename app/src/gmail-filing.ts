// src/gmail-filing.ts — moves the e-mail SCOPE finished reading into the "Scope" labels of Gmail, so the
// inbox holds only what SCOPE does not handle. A Gmail folder is a label: moving is adding it and removing INBOX and
// the category tabs.
//
// Idempotent and separate from reading: it takes finished queue items not filed yet (the old backlog included),
// changes their labels in batches and records what it did in `gmail_filed_messages`. A message whose label did not
// change is never touched again, so mail the user moved back by hand stays there.
//
// The only Gmail writes are labels.create and messages.batchModify with the labels below, INBOX
// and the categories. Never add a call
// that deletes, trashes, sends or marks as read.
import type { DbDriver } from "./db/driver.ts";
import { parseEmailEnvelope, type EmailEnvelopePayload } from "./email-intake-envelope.ts";
import { classifyMessageType, isDenylisted } from "./extraction-adapters/gmail-generic.ts";
import { classifyGmailError, describeCause, GmailRunError, isNotFound, providerCall, type FailureClass } from "./gmail-failure.ts";
import { listUnfiledEmailItems, type IntakeExtractionStatus, type UnfiledEmailItem } from "./intake-queue-store.ts";
import { runWithConcurrency } from "./lib/run-with-concurrency.ts";
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { classifyReply } from "./replies/matcher.mjs";

export const PARENT_LABEL = "Scope";
export const FILING_LABELS = { jobs: "Scope/Vagas", noJob: "Scope/Sem vaga" } as const;
export type FilingLabel = (typeof FILING_LABELS)[keyof typeof FILING_LABELS];

/** Items filed per run: a large backlog is spread over runs instead of holding one up. */
const ITEMS_PER_RUN = 500;
/** Messages per batchModify call (Gmail accepts 1000); progress is recorded after each batch. */
const BATCH_SIZE = 100;
const OUT_OF_SIGHT = ["INBOX", ...["PERSONAL", "SOCIAL", "PROMOTIONS", "UPDATES", "FORUMS"].map((c) => `CATEGORY_${c}`)];
const MYJOBHELPER_DOMAIN = "alerts.myjobhelper.com";
const STATUS_KEY = "gmail_intake.filing_status";

export interface FilingPolicy {
  /** Lifecycle terms (interview, rejection...) of the intake config. */
  denylistKeywords: string[];
  /** Domains known to send job alerts: allowlisted or learned from earlier imports. */
  alertDomains: Set<string>;
}

const LINKEDIN_THREAD_RE = /^https:\/\/www\.linkedin\.com\/(comm\/)?messaging\/thread\//i;

function isLifecycle(env: EmailEnvelopePayload, denylistKeywords: string[]): boolean {
  if (isDenylisted(env.subject, env.bodyText, denylistKeywords)) return true;
  return !["Unknown", "Noise"].includes(classifyReply({ from: env.from, subject: env.subject, body_snippet: env.bodyText }).type);
}

/** An "unsubscribe" footer alone proves nothing (staffing recruiters use it too): the sender must also be a known alert domain. */
/** A listed domain covers its subdomains, as Gmail's `from:` does. */
function isJobSource(senderDomain: string, domains: Set<string>): boolean {
  return [...domains].some((d) => senderDomain === d || senderDomain.endsWith(`.${d}`));
}

function isAutomated(env: EmailEnvelopePayload, alertDomains: Set<string>): boolean {
  const byAddress = classifyMessageType(env.from, "") === "alert";
  return byAddress || (isJobSource(env.senderDomain, alertDomains) && classifyMessageType(env.from, env.bodyText) === "alert");
}

/**
 * A message written to the user (a person, a recruiter's message, a calendar invite) stays exactly where it is, with
 * no Scope label. Bulk mail is recognized by who sends it.
 */
function isDirectConversation(env: EmailEnvelopePayload, policy: FilingPolicy): boolean {
  return env.links.some((l) => LINKEDIN_THREAD_RE.test(l)) || !isAutomated(env, policy.alertDomains);
}

/** The label of a finished item; null leaves the message exactly where it is. */
export function filingLabelOf(status: IntakeExtractionStatus, env: EmailEnvelopePayload, policy: FilingPolicy): FilingLabel | null {
  if (isDirectConversation(env, policy)) return null;
  // MyJobHelper words its alerts like an answer to an application ("seeing your application"); it never writes one.
  if (env.senderDomain !== MYJOBHELPER_DOMAIN && isLifecycle(env, policy.denylistKeywords)) return null;
  if (status !== "unrecognized") return FILING_LABELS.jobs;
  // Without a job, only the mailings of a known job source are SCOPE's to move.
  return isJobSource(env.senderDomain, policy.alertDomains) ? FILING_LABELS.noJob : null;
}

export type LabelIds = Map<FilingLabel, string>;

/** Finds the "Scope" labels (Gmail compares names ignoring case) and creates the missing ones. */
export async function ensureLabels(gmail: any): Promise<LabelIds> {
  const listed: any = await providerCall("labels.list", () => gmail.users.labels.list({ userId: "me" }));
  const idByName = new Map<string, string>((listed.data.labels ?? []).map((l: { id: string; name: string }) => [l.name.toLowerCase(), l.id]));
  const ensure = async (name: string): Promise<string> => {
    const known = idByName.get(name.toLowerCase());
    if (known) return known;
    const created: any = await providerCall("labels.create", () => gmail.users.labels.create({ userId: "me", requestBody: { name, labelListVisibility: "labelShow", messageListVisibility: "show" } }));
    return created.data.id;
  };
  await ensure(PARENT_LABEL);
  const ids: LabelIds = new Map();
  for (const name of Object.values(FILING_LABELS)) ids.set(name, await ensure(name));
  return ids;
}

interface LabelChange {
  addLabelIds: string[];
  removeLabelIds: string[];
}

/** A filed message keeps its Scope label alone: out of the inbox and out of Gmail's category tabs. */
export function labelChange(label: FilingLabel, ids: LabelIds): LabelChange {
  const others = [...ids].filter(([name]) => name !== label).map(([, id]) => id);
  return { addLabelIds: [ids.get(label)!], removeLabelIds: [...others, ...OUT_OF_SIGHT] };
}

/** Applies one change; returns the ids that no longer exist in the mailbox. */
async function modify(gmail: any, ids: string[], change: LabelChange): Promise<string[]> {
  try {
    await providerCall("messages.batchModify", () => gmail.users.messages.batchModify({ userId: "me", requestBody: { ids, ...change } }));
    return [];
  } catch (e: unknown) {
    if (!isNotFound(e)) throw e;
    if (ids.length === 1) return ids;
    // One deleted message must not hold the rest of its batch back.
    const gone: string[] = [];
    for (const id of ids) gone.push(...(await modify(gmail, [id], change)));
    return gone;
  }
}

async function recordFiled(db: DbDriver, item: UnfiledEmailItem, label: FilingLabel | null): Promise<void> {
  await db.exec(
    `INSERT INTO gmail_filed_messages (message_id, label, item_updated_at, filed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET label = excluded.label, item_updated_at = excluded.item_updated_at, filed_at = excluded.filed_at`,
    [item.messageId, label, item.updatedAt, new Date().toISOString()],
  );
}

export interface FilingContext {
  db: DbDriver;
  gmail: any;
  policy: FilingPolicy;
  /** Reads a message again when retention already cleared its stored payload. */
  readEnvelope: (messageId: string) => Promise<EmailEnvelopePayload>;
  concurrency: number;
}

interface Decision {
  item: UnfiledEmailItem;
  /** null: nothing to move (a direct conversation, or the message no longer exists). */
  label: FilingLabel | null;
}

async function decide(ctx: FilingContext, item: UnfiledEmailItem): Promise<Decision> {
  let env: EmailEnvelopePayload;
  try {
    env = item.payload === null ? await ctx.readEnvelope(item.messageId) : parseEmailEnvelope(item);
  } catch (e: unknown) {
    if (isNotFound(e)) return { item, label: null };
    throw e;
  }
  return { item, label: filingLabelOf(item.extractionStatus, env, ctx.policy) };
}

async function fileBatch(ctx: FilingContext, items: UnfiledEmailItem[], ids: LabelIds): Promise<number> {
  const decisions: Decision[] = [];
  await runWithConcurrency(items, ctx.concurrency, async (item) => { decisions.push(await decide(ctx, item)); });

  const groups = new Map<FilingLabel, Decision[]>();
  for (const d of decisions) {
    if (d.label === null || d.label === d.item.filedLabel) {
      await recordFiled(ctx.db, d.item, d.label);
      continue;
    }
    groups.set(d.label, [...(groups.get(d.label) ?? []), d]);
  }

  let filed = 0;
  for (const [label, group] of groups) {
    const gone = new Set(await modify(ctx.gmail, group.map((d) => d.item.messageId), labelChange(label, ids)));
    for (const d of group) await recordFiled(ctx.db, d.item, gone.has(d.item.messageId) ? null : d.label);
    filed += group.length - gone.size;
  }
  return filed;
}

export interface FilingStatus {
  /** `consent_needed`: the stored Gmail access may read but not move mail. */
  state: "ok" | "consent_needed" | "failed";
  at: string;
  filed: number;
  failureClass?: FailureClass;
  detail?: string;
}

/** Files the finished mail. Never throws: a failure is the returned status and the next run resumes. */
export async function fileProcessedMail(open: () => Promise<FilingContext>): Promise<FilingStatus> {
  let filed = 0;
  try {
    const ctx = await open();
    const items = await listUnfiledEmailItems(ctx.db, ITEMS_PER_RUN);
    if (items.length > 0) {
      const ids = await ensureLabels(ctx.gmail);
      for (let i = 0; i < items.length; i += BATCH_SIZE) filed += await fileBatch(ctx, items.slice(i, i + BATCH_SIZE), ids);
    }
    return { state: "ok", at: new Date().toISOString(), filed };
  } catch (e: unknown) {
    const failureClass = classifyGmailError(e);
    return { state: failureClass === "auth_other" ? "consent_needed" : "failed", at: new Date().toISOString(), filed, failureClass, detail: e instanceof GmailRunError ? e.detail : describeCause(e) };
  }
}

export async function writeFilingStatus(db: DbDriver, status: FilingStatus): Promise<void> {
  await db.exec(
    "INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    [STATUS_KEY, JSON.stringify(status), status.at],
  );
}

/** The last filing result, or null before the first one. */
export async function readFilingStatus(db: DbDriver): Promise<FilingStatus | null> {
  const [row] = await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [STATUS_KEY]);
  return row ? (JSON.parse(row.value) as FilingStatus) : null;
}
