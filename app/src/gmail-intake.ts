#!/usr/bin/env node
/**
 * TypeScript replacement for gmail-intake.py — Gmail job-alert intake for
 * SCOPE.
 *
 * Reading never changes the mailbox. After extraction, a separate step
 * (src/gmail-filing.ts, OAuth scope gmail.modify) moves the finished mail into
 * the "Scope" labels; nothing here deletes, trashes, sends or marks as read.
 * Pulls messages from a configured label
 * allowlist, extracts links, resolves aggregator/redirect URLs to their
 * canonical destination, dedupes against what SCOPE already knows
 * (data/scan-history.tsv + data/pipeline.md), and appends only new,
 * resolvable, job-shaped candidates to data/pipeline.md as Pending rows
 * carrying `| source: {Sender}`.
 *
 * Usage:
 *   npm run gmail-intake:run                          # dry-run (default)
 *   npm run gmail-intake:run -- --apply                # write + advance checkpoint
 *   npm run gmail-intake:run -- --max-emails 20
 *   npm run gmail-intake:run -- --config config/gmail-intake.yml
 *
 * Everything here is additive and reversible: candidates only ever gain a
 * Pending row in data/pipeline.md (never auto-evaluated, never auto-applied
 * to). See modes/pipeline.md § Email Alert Intake for the human-in-the-loop
 * workflow this feeds into.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import {
  GmailAuthError,
  GmailRunError,
  classifyGmailError,
  describeCause,
  failureClassToExitCode,
  providerCall,
  type FailureClass,
} from "./gmail-failure.ts";
import { SCOPES } from "./gmail-oauth.ts";
import { fileProcessedMail, writeFilingStatus, type FilingPolicy } from "./gmail-filing.ts";
import { ensureGmailFilingSchema } from "./gmail-filing-migration.ts";
import { writeFailureDetail } from "./gmail-failure-channel.ts";
import { admitOrExit } from "./maintenance/state.ts";
import { bootstrapLiveSecrets } from "./secrets-live-bootstrap.ts";
import type { SecretStore } from "./secret-store.ts";
import { DbDriver } from "./db/driver.ts";
import { openDriver as openPipelineDriver, pipelineDbPathFor } from "./lib/pipeline-db-path.ts";
import { runWithConcurrency } from "./lib/run-with-concurrency.ts";
import { enqueueIntakeItem } from "./intake-queue-store.ts";
import { buildEmailQueueItem, type EmailAnchor, type EmailEnvelopePayload, unescapeHtml } from "./email-intake-envelope.ts";
import { drainEmailQueue, previewEmailItem, type EmailExtractionOptions } from "./opportunity-extraction-email.ts";
import { applyIntakePayloadRetention } from "./intake-retention.ts";
import { AdapterRegistry } from "./opportunity-extraction.ts";
import { createGmailGenericAdapter } from "./extraction-adapters/gmail-generic.ts";
import { createMyJobHelperAdapter, createWellfoundAdapter } from "./extraction-adapters/digest-row-adapters.ts";
// gmail-intake-store.ts / runtime-settings-store.ts are untyped libs (same
// ones scan.mjs uses); loaded via dynamic import + explicit `any` rather than
// a static import to avoid needing a hand-maintained .d.ts for them.
const gmailIntakeStore: any = await import("../lib/gmail-intake-store.ts");
const runtimeSettingsStore: any = await import("../lib/runtime-settings-store.ts");
import * as emailIntakeLogger from "../lib/email-intake-logger.ts";
import { writeLogLineSafe } from "./logger.ts";
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Upper bound for ONE request to Google (token refresh or an API call). Without
// it a half-open connection leaves the run - and its occurrence - Running forever.
// The scheduler additionally bounds the whole run (gmail-intake-scheduler.ts).
export const PROVIDER_TIMEOUT_MS = 30_000;

const DEFAULT_CONFIG = path.join(APP_ROOT, "config", "gmail-intake.yml");
const DEFAULT_PIPELINE = path.join(process.env.SCOPE_PRIVATE_DIR || APP_ROOT, "data", "pipeline.md");
// Checkpoint (processed message ids + last run) and learned-sender stats now
// live in PostgreSQL (gmail_intake_processed_messages/_learned_senders/_meta,
// migration v5) via lib/gmail-intake-store.ts — the cutover ADR-0009 deferred
// pending a supervised live-cycle observation. Poll interval, email lookback
// window, concurrency, active window, and the enabled flag live in
// PostgreSQL's runtime_settings table (migration v7) via
// lib/runtime-settings-store.ts, read fresh at the start of every run so a
// settings change never requires editing this file or restarting the
// systemd unit.

const HREF_RE = /href=["'](https?:\/\/[^"'>\s]+)["']/gi;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

const DEFAULT_DENYLIST_KEYWORDS = [
  "thank you for applying", "thank you for your application",
  "your application", "application received", "application status",
  "interview scheduled", "interview confirmation", "invite you to interview",
  "we regret to inform", "not moving forward", "unfortunately",
  "position has been filled", "decided to move forward with other candidates",
];

const DEFAULT_SUBJECT_KEYWORDS = [
  "job", "career", "hiring", "opportunity", "position", "role",
  "application", "recruiter", "interview",
];


export interface Config {
  labels: string[];
  labelPrefixes: string[];
  includeBroadLabels: boolean;
  broadLabels: string[];
  subjectKeywords: string[];
  denylistKeywords: string[];
  senderAllowlistDomains: string[];
  senderDenylistDomains: string[];
  learnedSenderThreshold: number;
  pipelineFile: string;
  maxEmails: number;
  resolveTimeoutMs: number;
  /**
   * MyJobHelper alerts carry ~15-30 rows each. The dedicated adapter is opt-in at config level so installations choose that volume explicitly.
   */
  extractMyJobHelper: boolean;
}

/** The extraction adapters Email Intake dispatches to: provider-specific ones first, the generic one as the fallback. */
export function buildEmailAdapterRegistry(cfg: Pick<Config, "denylistKeywords" | "extractMyJobHelper">): AdapterRegistry {
  const registry = new AdapterRegistry()
    .register(createGmailGenericAdapter({ denylistKeywords: cfg.denylistKeywords }))
    .register(createWellfoundAdapter());
  if (cfg.extractMyJobHelper) registry.register(createMyJobHelperAdapter());
  return registry;
}

export function defaultConfig(): Config {
  return {
    labels: ["Jobs", "Career-Alerts", "Career-Opportunities"],
    labelPrefixes: ["Jobs", "Career"],
    includeBroadLabels: false,
    broadLabels: ["inbox", "category:promotions"],
    subjectKeywords: [...DEFAULT_SUBJECT_KEYWORDS],
    denylistKeywords: [...DEFAULT_DENYLIST_KEYWORDS],
    senderAllowlistDomains: [],
    senderDenylistDomains: [],
    learnedSenderThreshold: 2,
    pipelineFile: DEFAULT_PIPELINE,
    maxEmails: 300,
    resolveTimeoutMs: 8000,
    extractMyJobHelper: false,
  };
}

export function loadConfig(configPath: string): Config {
  const cfg = defaultConfig();
  if (!existsSync(configPath)) return cfg;
  const raw = (yaml.load(readFileSync(configPath, "utf-8")) ?? {}) as Record<string, any>;
  const listKeys: [string, keyof Config][] = [
    ["labels", "labels"],
    ["label_prefixes", "labelPrefixes"],
    ["broad_labels", "broadLabels"],
    ["subject_keywords", "subjectKeywords"],
    ["denylist_keywords", "denylistKeywords"],
    ["sender_allowlist_domains", "senderAllowlistDomains"],
    ["sender_denylist_domains", "senderDenylistDomains"],
  ];
  for (const [rawKey, cfgKey] of listKeys) {
    if (raw[rawKey] !== undefined) (cfg as any)[cfgKey] = [...raw[rawKey]];
  }
  // Where the pipeline queue lives; a sandboxed run (fault-injection harness) points it away from the real one. Log
  // locations are not configurable here: the canonical logger owns them (SCOPE_LOG_DIR isolates).
  if (raw.pipeline_file !== undefined) cfg.pipelineFile = path.resolve(APP_ROOT, String(raw.pipeline_file));
  if (raw.include_broad_labels !== undefined) cfg.includeBroadLabels = Boolean(raw.include_broad_labels);
  if (raw.max_emails !== undefined) cfg.maxEmails = Number(raw.max_emails);
  if (raw.extract_myjobhelper !== undefined) cfg.extractMyJobHelper = Boolean(raw.extract_myjobhelper);
  if (raw.learned_sender_threshold !== undefined) cfg.learnedSenderThreshold = Number(raw.learned_sender_threshold);
  return cfg;
}

export interface LearnedSenderEntry {
  count_seen: number;
  count_imported: number;
  first_seen: string;
  last_seen: string;
}
export type LearnedSenders = Record<string, LearnedSenderEntry>;

export function loadLearnedSenders(p: string): LearnedSenders {
  if (existsSync(p)) return JSON.parse(readFileSync(p, "utf-8"));
  return {};
}

export function saveLearnedSenders(p: string, data: LearnedSenders): void {
  mkdirSync(path.dirname(p), { recursive: true });
  const sorted: LearnedSenders = {};
  for (const k of Object.keys(data).sort()) sorted[k] = data[k];
  writeFileSync(p, JSON.stringify(sorted, null, 2));
}

/** Sender domains with enough past imports to be trusted as job-alert senders. */
export function graduatedDomains(learned: LearnedSenders, threshold: number): string[] {
  return Object.entries(learned).filter(([, s]) => (s.count_imported ?? 0) >= threshold).map(([d]) => d);
}

export function senderDomain(fromHeader: string): string {
  const m = fromHeader.match(/@([\w.-]+)/);
  return m ? m[1].toLowerCase() : "";
}

/** Runs a local dependency (SecretStore, PostgreSQL, config file...) and names it when it fails. */
export async function localDependency<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: unknown) {
    if (e instanceof GmailRunError) throw e;
    throw new GmailRunError("local_dependency", `[gmail-intake] ${name} unavailable: ${describeCause(e)}`, { cause: e, detail: `${name}: ${describeCause(e)}` });
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Gmail `users.messages.list` contract: an object with an optional `messages`
 * array of {id} and a numeric `resultSizeEstimate` (a legitimately empty mailbox
 * omits `messages`). Anything else - an HTML page, `{}`, a string - must never be
 * read as "0 messages".
 */
export function validateListResponse(data: unknown): { messages: { id: string }[]; nextPageToken?: string } {
  if (!isPlainObject(data)) throw new GmailRunError("provider_error", "[gmail-intake] messages.list returned a non-object payload", { detail: `messages.list: payload is not a JSON object (${typeof data})` });
  const { messages, resultSizeEstimate, nextPageToken } = data;
  if (messages === undefined && typeof resultSizeEstimate !== "number") {
    throw new GmailRunError("provider_error", "[gmail-intake] messages.list payload has neither messages nor resultSizeEstimate", { detail: "messages.list: payload has neither `messages` nor `resultSizeEstimate`" });
  }
  if (messages !== undefined && (!Array.isArray(messages) || messages.some((m) => !isPlainObject(m) || typeof m.id !== "string" || m.id === ""))) {
    throw new GmailRunError("provider_error", "[gmail-intake] messages.list `messages` is malformed", { detail: "messages.list: `messages` is not an array of objects with a string id" });
  }
  return { messages: (messages ?? []) as { id: string }[], nextPageToken: typeof nextPageToken === "string" ? nextPageToken : undefined };
}

/** Gmail `users.messages.get` (format=full) contract: the requested id and a payload object. */
export function validateMessage(data: unknown, expectedId: string): any {
  if (!isPlainObject(data) || data.id !== expectedId || !isPlainObject(data.payload)) {
    throw new GmailRunError("provider_error", `[gmail-intake] messages.get returned an unexpected payload`, { detail: "messages.get: payload is not a message object with the requested id and a payload" });
  }
  return data;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Lists the labels under the configured prefixes. A failure is retried once and then FAILS the run with a classified
 * provider error (Issue #181): swallowing it ran the query with labels that do not exist, so label-only mail was
 * skipped for that run with no Health signal. The next scheduled cycle simply retries.
 */
export async function resolveLabelIds(gmail: any, prefixes: string[], opts: { attempts?: number; delayMs?: number } = {}): Promise<string[]> {
  const attempts = opts.attempts ?? 2;
  let resp: any;
  for (let attempt = 1; ; attempt++) {
    try {
      resp = await providerCall("labels.list", () => gmail.users.labels.list({ userId: "me" }));
      break;
    } catch (e: unknown) {
      if (attempt >= attempts) throw e;
      console.error(`[gmail-intake] WARNING: labels.list failed (attempt ${attempt} of ${attempts}); retrying`);
      await sleep(opts.delayMs ?? 1000);
    }
  }
  const names: string[] = [];
  for (const lbl of resp.data.labels ?? []) {
    const name = lbl.name ?? "";
    for (const prefix of prefixes) {
      if (name === prefix || name.startsWith(prefix + "/")) {
        names.push(name);
        break;
      }
    }
  }
  return names;
}

/** Upper bound of listing pages per run (500 ids each): a runaway query can never page forever. */
export const MAX_LIST_PAGES = 100;

export interface ListedMessages {
  /** The ids to hand to the collector: already-processed ones met on the way, plus at most `maxEmails` new ones. */
  messages: { id: string }[];
  /** Ids the listing returned before it stopped. */
  matched: number;
  alreadyProcessed: number;
  /** New (unprocessed) ids in `messages`. */
  toProcess: number;
  /** True when more matches remain that this run did not reach (cap on new messages, or the page bound). */
  truncated: boolean;
}

/**
 * Pages `messages.list` until `maxEmails` UNPROCESSED messages are collected (Issue #183). The old loop stopped at
 * `maxEmails` ids counting the processed ones too, so with more matches than the cap the older unprocessed mail was
 * never reached and nothing said so. The result says what was matched, skipped and left.
 */
export async function listMessagesToProcess(gmail: any, query: string, seenMessageIds: Set<string>, maxEmails: number): Promise<ListedMessages> {
  const messages: { id: string }[] = [];
  let matched = 0;
  let alreadyProcessed = 0;
  let toProcess = 0;
  let pageToken: string | undefined;
  let pages = 0;
  let truncated = false;
  do {
    const results: any = await providerCall("messages.list", () => gmail.users.messages.list({ userId: "me", q: query, maxResults: 500, pageToken }));
    const page = validateListResponse(results.data);
    pageToken = page.nextPageToken;
    pages++;
    for (const m of page.messages) {
      if (toProcess >= maxEmails && !seenMessageIds.has(m.id)) { truncated = true; break; }
      matched++;
      messages.push(m);
      if (seenMessageIds.has(m.id)) alreadyProcessed++; else toProcess++;
    }
    if (truncated) break;
    if (pageToken && pages >= MAX_LIST_PAGES) { truncated = true; break; }
  } while (pageToken);
  return { messages, matched, alreadyProcessed, toProcess, truncated };
}

const RENEWAL_HINT =
  `This script never runs an interactive OAuth flow. Fix by renewing the access in SCOPE: ` +
  `Health > Email intake > Renew email access.`;

function refreshFailureMessage(failureClass: FailureClass, cause: string): string {
  switch (failureClass) {
    case "auth_invalid_grant":
      return (
        `[gmail-intake] token refresh rejected by Google (${cause}) — the Gmail OAuth refresh token ` +
        `(SecretStore scope=gmail, key=token) is expired or was revoked and needs renewal. ${RENEWAL_HINT}`
      );
    case "auth_invalid_client":
      return (
        `[gmail-intake] Google rejected the OAuth client (${cause}) — the client id/secret stored with the token is not accepted ` +
        `(client deleted, disabled or mistyped). Renewing the token alone will not fix this: correct the OAuth client credentials first. ${RENEWAL_HINT}`
      );
    case "auth_other":
      return (
        `[gmail-intake] token refresh rejected by Google with an OAuth error (${cause}) — the stored Gmail ` +
        `OAuth client/token is not accepted. ${RENEWAL_HINT}`
      );
    case "network":
    case "network_dns":
    case "timeout":
      return (
        `[gmail-intake] token refresh failed because Google could not be reached (${cause}) — this is not an ` +
        `expired token; no OAuth renewal is needed. The next scheduled run retries.`
      );
    case "provider_rate_limited":
    case "provider_unavailable":
      return `[gmail-intake] token refresh failed on Google's side (${cause}) — not an expired token; no OAuth renewal is needed. The next scheduled run retries.`;
    case "provider_error":
      return `[gmail-intake] token refresh got an unusable answer from Google (${cause}) — not an expired token.`;
    default:
      return `[gmail-intake] token refresh failed for an unclassified reason (${cause}).`;
  }
}

export interface StoredToken {
  token?: string;
  refresh_token: string;
  client_id: string;
  client_secret: string;
  scopes?: string[];
  expiry?: string | null;
}

/**
 * Validates the token JSON read from the SecretStore. A token that exists but
 * cannot be used is NOT "missing" (the operator must re-create it, not hunt for
 * it) and must not reach Google as a doomed request. Error text names fields
 * only - never a value, never the parser's snippet of the input.
 */
export function parseTokenCredentials(tokenJson: string): StoredToken {
  const malformed = (detail: string) =>
    new GmailAuthError("auth_malformed_credentials", `[gmail-intake] the stored Gmail token (SecretStore scope=gmail, key=token) is unusable: ${detail}. ${RENEWAL_HINT}`, { detail });
  let parsed: unknown;
  try {
    parsed = JSON.parse(tokenJson);
  } catch {
    throw malformed("it is not valid JSON");
  }
  if (!isPlainObject(parsed)) throw malformed("it is not a JSON object");
  const bad = ["refresh_token", "client_id", "client_secret"].filter((k) => typeof parsed[k] !== "string" || parsed[k].trim() === "");
  if (bad.length) throw malformed(`required field(s) missing or not text: ${bad.join(", ")}`);
  if (parsed.token !== undefined && typeof parsed.token !== "string") throw malformed("field token is not text");
  if (parsed.scopes !== undefined && (!Array.isArray(parsed.scopes) || parsed.scopes.some((x: unknown) => typeof x !== "string"))) throw malformed("field scopes is not a list of text");
  if (parsed.expiry != null && (typeof parsed.expiry !== "string" || Number.isNaN(new Date(parsed.expiry).getTime()))) throw malformed("field expiry is not a valid date");
  return parsed as StoredToken;
}

// `deps.createClient` is a test seam so the refresh path can be exercised
// without network; production call sites pass nothing and get the real client.
export interface AuthenticateDeps {
  createClient?: (opts: { clientId?: string; clientSecret?: string; timeoutMs?: number }) => Pick<OAuth2Client, "setCredentials" | "getAccessToken">;
  providerTimeoutMs?: number;
}

export async function authenticate(secretStore: SecretStore, deps: AuthenticateDeps = {}): Promise<any> {
  const timeoutMs = deps.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS;
  const tokenJson = await localDependency("SecretStore (gmail token)", () => secretStore.getSecret("gmail", "token"));
  if (!tokenJson) {
    throw new GmailAuthError(
      "auth_missing_credentials",
      `No Gmail token in SecretStore (scope=gmail, key=token) — a Google OAuth consent-screen refresh token ` +
        `expires after ~7 days while the app is in 'Testing' publish status, or was revoked, or the credential ` +
        `was never migrated. ${RENEWAL_HINT}`,
      { detail: "No Gmail token in SecretStore (scope=gmail, key=token)" },
    );
  }
  const tokenData = parseTokenCredentials(tokenJson);
  const client = (deps.createClient ?? ((o) => new OAuth2Client({ clientId: o.clientId, clientSecret: o.clientSecret, transporterOptions: { timeout: o.timeoutMs } })))({
    clientId: tokenData.client_id,
    clientSecret: tokenData.client_secret,
    timeoutMs,
  });
  client.setCredentials({
    access_token: tokenData.token,
    refresh_token: tokenData.refresh_token,
    expiry_date: tokenData.expiry ? new Date(tokenData.expiry).getTime() : undefined,
    scope: (tokenData.scopes ?? SCOPES).join(" "),
  });

  try {
    await client.getAccessToken();
  } catch (e: unknown) {
    const classified = classifyGmailError(e);
    // The request reached the refresh endpoint and came back unusable: the provider's fault, not "unknown".
    const failureClass: FailureClass = classified === "unknown" ? "provider_error" : classified;
    throw new GmailAuthError(failureClass, refreshFailureMessage(failureClass, describeCause(e)), { cause: e });
  }

  return google.gmail({ version: "v1", auth: client as OAuth2Client, timeout: timeoutMs });
}

function parseHeaders(headers: { name?: string; value?: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    out[(h.name ?? "").toLowerCase()] = h.value ?? "";
  }
  return out;
}

function decodeBase64Url(data: string): string {
  try {
    return Buffer.from(data, "base64url").toString("utf-8");
  } catch {
    return "";
  }
}

export function extractBodyAndLinks(payload: any): [string, string[]] {
  const textParts: string[] = [];
  const links: string[] = [];

  function walk(part: any): void {
    const mime = part.mimeType ?? "";
    const bodyData = part.body?.data ?? "";
    if (bodyData && (mime === "text/plain" || mime === "text/html")) {
      const decoded = decodeBase64Url(bodyData);
      if (mime === "text/html") {
        for (const m of decoded.matchAll(HREF_RE)) {
          links.push(unescapeHtml(m[1]));
        }
        textParts.push(decoded.replace(/<[^>]+>/g, " "));
      } else {
        textParts.push(decoded);
        for (const m of decoded.matchAll(URL_RE)) {
          links.push(m[0]);
        }
      }
    }
    for (const sub of part.parts ?? []) {
      walk(sub);
    }
  }

  walk(payload ?? {});
  return [textParts.join("\n").trim(), [...new Set(links)]];
}

const ANCHOR_RE = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
const MAX_ANCHORS = 400;

function htmlToLines(html: string): string[] {
  const text = html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, "\n").replace(/&nbsp;/g, " ");
  return unescapeHtml(text).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/**
 * The HTML anchors of a message with their visible text and the text lines just before them (Story #270):
 * what Email Intake needs to hand over so a digest row (company, location, title, link) can be rebuilt without
 * guessing which link belongs to which line. Only http(s) hrefs; capped so a hostile message stays small.
 */
export function extractAnchors(payload: any): EmailAnchor[] {
  const out: EmailAnchor[] = [];
  function walk(part: any): void {
    const data = part.body?.data ?? "";
    if (data && part.mimeType === "text/html") {
      const html = decodeBase64Url(data);
      let prevEnd = 0;
      for (const m of html.matchAll(ANCHOR_RE)) {
        const start = m.index ?? 0;
        const href = unescapeHtml(m[1] ?? m[2] ?? "").trim();
        if (/^https?:\/\//i.test(href) && out.length < MAX_ANCHORS) {
          const cells = htmlToLines(m[3]);
          out.push({
            href,
            text: cells.join(" ").slice(0, 300),
            cells: cells.slice(0, 8),
            before: htmlToLines(html.slice(prevEnd, start)).slice(-3).map((l) => l.slice(0, 160)),
          });
        }
        prevEnd = start + m[0].length;
      }
    }
    for (const sub of part.parts ?? []) walk(sub);
  }
  walk(payload ?? {});
  return out;
}

export function guessSourceLabel(fromHeader: string): string {
  const m = fromHeader.match(/^"?([^"<]+?)"?\s*</);
  const name = m ? m[1].trim() : fromHeader.split("@")[0];
  return name || "unknown";
}

export interface Checkpoint {
  processed_message_ids: string[];
  last_run_iso: string | null;
}

// Checkpoint is now DB-backed (gmailIntakeStore.loadCheckpoint/saveCheckpoint
// against PostgreSQL) — see the cutover note above the dynamic imports.
// It is kept ONLY as a performance optimization (skip re-fetching a message
// body we've already processed); it is never the dedup authority. The
// identity decision of Posting Enrichment (one transaction transaction
// per link) is: a message id missing from the checkpoint (e.g. after
// downtime) is safely reprocessed and any job link already imported is
// recognized as a duplicate source, never duplicated.

/**
 * Appends one per-message decision to the audit trail (`gmail-intake-audit-YYYY-MM-DD.jsonl`) through the shared logger (Taiga Issue #315, #324): daily JSONL,
 * redacted, pruned by the scheduler's retention pass, best-effort. The entry fields travel under `metadata`.
 */
export function appendLog(entry: Record<string, unknown>, runId: string = emailIntakeLogger.AUDIT_COMPONENT): void {
  const { ts, ...fields } = entry;
  emailIntakeLogger.logAuditDecision(runId, fields, typeof ts === "string" ? ts : undefined);
}

export function buildQuery(cfg: Config, resolvedLabelNames: string[], learnedDomains: string[], lookbackDays: number = 7): string {
  const allTrusted = [...new Set([...resolvedLabelNames, ...cfg.labels])].sort();
  const labelTerms = allTrusted.map((lbl) => `label:"${lbl}"`).join(" OR ");
  const trustedClause = labelTerms ? `(${labelTerms})` : "";

  let broadClause = "";
  if (cfg.includeBroadLabels) {
    const subjectTerms = cfg.subjectKeywords.join(" OR ");
    const allSenders = [...new Set([...cfg.senderAllowlistDomains, ...learnedDomains])].sort();
    const senderClause = allSenders.map((d) => `from:${d}`).join(" OR ");
    const signalParts = [
      subjectTerms ? `subject:(${subjectTerms})` : "",
      senderClause ? `(${senderClause})` : "",
    ].filter(Boolean);
    const signalClause = signalParts.join(" OR ");
    if (signalClause) {
      if (cfg.broadLabels.length) {
        const broadScope = cfg.broadLabels.join(" OR ");
        broadClause = `((${broadScope}) (${signalClause}))`;
      } else {
        broadClause = `(${signalClause})`;
      }
    }
  }

  const parts = [trustedClause, broadClause].filter(Boolean);
  let query = parts.length > 1 ? parts.map((p) => `(${p})`).join(" OR ") : parts[0] ?? "";

  if (cfg.senderDenylistDomains.length) {
    query += " " + cfg.senderDenylistDomains.map((d) => `-from:${d}`).join(" ");
  }

  query = `${query} newer_than:${Math.max(1, Math.round(lookbackDays))}d`;
  return query.trim();
}

interface CliArgs {
  apply: boolean;
  maxEmails: number | null;
  config: string;
  providerTimeoutMs: number | null;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { apply: false, maxEmails: null, config: DEFAULT_CONFIG, providerTimeoutMs: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--max-emails") args.maxEmails = Number(argv[++i]);
    else if (a === "--config") args.config = path.resolve(APP_ROOT, argv[++i]);
    else if (a === "--provider-timeout-ms") args.providerTimeoutMs = Number(argv[++i]);
  }
  return args;
}

/**
 * Closes a failed run: logs it, hands the class + cause to the scheduler over the
 * failure channel and returns the class's exit code. A typed error keeps its class;
 * an untyped one is classified from structured evidence, and what the classifier
 * cannot place is an unexpected exception inside this process (`internal_error`).
 */
export function reportRunFailure(runId: string, e: unknown): number {
  const classified = classifyGmailError(e);
  const failureClass: FailureClass = classified === "unknown" ? "internal_error" : classified;
  const detail = e instanceof GmailRunError ? e.detail : describeCause(e);
  console.error(e instanceof Error ? e.message : String(e));
  emailIntakeLogger.logEvent({ runId, level: "ERROR", step: "job.error", message: "Run aborted", error: e, metadata: { failureClass, cause: detail } });
  // Original cause for the scheduler's occurrence row (dedicated channel, not stdout/logs).
  writeFailureDetail({ class: failureClass, message: detail });
  return failureClassToExitCode(failureClass);
}

export async function main(argv: string[] = process.argv.slice(2), deps: { authenticateDeps?: AuthenticateDeps } = {}): Promise<number> {
  const runId = process.env.EMAIL_INTAKE_RUN_ID || emailIntakeLogger.generateRunId();
  try {
    return await runIntake(runId, argv, deps);
  } catch (e: unknown) {
    return reportRunFailure(runId, e);
  }
}

async function fetchMessage(gmail: any, id: string): Promise<any> {
  const resp: any = await providerCall("messages.get", () => gmail.users.messages.get({ userId: "me", id, format: "full" }));
  return validateMessage(resp.data, id);
}

/** The decoded message as the intake queue stores it. */
function envelopeOf(msg: any): EmailEnvelopePayload {
  const headers = parseHeaders(msg.payload?.headers ?? []);
  const from = headers["from"] ?? "";
  const [bodyText, links] = extractBodyAndLinks(msg.payload);
  return {
    messageId: msg.id,
    subject: headers["subject"] ?? "",
    from,
    senderDomain: senderDomain(from),
    date: headers["date"] ?? "",
    labelIds: msg.labelIds ?? [],
    bodyText,
    links,
    anchors: extractAnchors(msg.payload),
  };
}

export interface Collected {
  fetchAttempted: number;
  fetchErrors: GmailRunError[];
  /** Messages whose envelope the queue has confirmed (apply mode); the run's checkpoint additions. */
  newlyProcessedIds: string[];
  /** Dry-run only: decoded envelopes kept in memory, nothing is written. */
  preview: { payload: EmailEnvelopePayload; providerHint: string }[];
}

export interface CollectContext {
  runId: string;
  gmail: any;
  messages: { id?: string }[];
  seenMessageIds: Set<string>;
  concurrency: number;
  stats: { seen: number; already_processed: number; fetch_errors: number };
  audit: (entry: Record<string, unknown>) => void;
  /** null = dry-run: decode only, write nothing. */
  queueDb: DbDriver | null;
  /** Records the message in the checkpoint; called only after the queue has confirmed its envelope. */
  markProcessed: (messageId: string) => Promise<void>;
}

/**
 * Email Intake proper: read each selected Gmail message, decode it and hand ONE
 * envelope per message to the Unified Intake Queue. The message joins the
 * checkpoint only after the enqueue is confirmed, so a crash in between leaves it
 * to be collected again (the enqueue is idempotent by message id). Nothing here
 * extracts, resolves or dedups opportunities.
 */
export async function collectMessages(ctx: CollectContext): Promise<Collected> {
  const { runId, gmail, stats } = ctx;
  const out: Collected = { fetchAttempted: 0, fetchErrors: [], newlyProcessedIds: [], preview: [] };

  const collectOne = async (m: { id?: string }): Promise<void> => {
    const msgId = m.id!;
    stats.seen++;
    emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "message.process.start", message: "Processing message", metadata: { messageId: msgId } });
    if (ctx.seenMessageIds.has(msgId)) {
      stats.already_processed++;
      emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "message.process.result", message: "Already processed (checkpoint)", metadata: { messageId: msgId, decision: "already_processed" } });
      return;
    }

    let msg: any;
    out.fetchAttempted++;
    try {
      msg = await fetchMessage(gmail, msgId);
    } catch (e: any) {
      stats.fetch_errors++;
      if (e instanceof GmailRunError) out.fetchErrors.push(e);
      ctx.audit({ ts: new Date().toISOString(), id: msgId, decision: "error", reason: e instanceof GmailRunError ? e.detail : e.message });
      return;
    }

    const payload = envelopeOf(msg);
    const providerHint = guessSourceLabel(payload.from);

    if (!ctx.queueDb) {
      out.preview.push({ payload, providerHint });
      return;
    }
    const queueDb = ctx.queueDb;
    const { created } = await localDependency("intake queue (PostgreSQL)", () => enqueueIntakeItem(queueDb, buildEmailQueueItem(payload, providerHint)));
    await ctx.markProcessed(msgId);
    out.newlyProcessedIds.push(msgId);
    emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "message.process.result", message: "Envelope handed to the intake queue", metadata: { messageId: msgId, links: payload.links.length, queued: created ? "new" : "already_queued" } });
  };

  await runWithConcurrency(ctx.messages, ctx.concurrency, collectOne);
  return out;
}

async function runIntake(runId: string, argv: string[], deps: { authenticateDeps?: AuthenticateDeps }): Promise<number> {
  if (argv.includes("--apply")) admitOrExit("gmail-intake");
  emailIntakeLogger.logEvent({ runId, level: "INFO", step: "job.start", message: "Email intake run starting" });

  const args = parseArgs(argv);
  const cfg = await localDependency(`config file ${path.basename(args.config)}`, () => loadConfig(args.config));
  if (args.maxEmails) cfg.maxEmails = args.maxEmails;

  const dryRun = !args.apply;
  const mode = args.apply ? "APPLY" : "DRY-RUN";

  // Settings are re-read from the canonical PostgreSQL runtime at the start of every run — never
  // cached across runs — so a dashboard/CLI edit takes effect on the very next cycle with no restart.
  type IntakeSettings = { pollIntervalMinutes: number; emailLookbackDays: number; concurrency: number; activeWindowStart: string; activeWindowEnd: string };
  const settings: IntakeSettings = await localDependency("runtime settings (PostgreSQL)", async () => {
    const settingsDb = await openPipelineDriver(pipelineDbPathFor(cfg.pipelineFile));
    try {
      return await runtimeSettingsStore.getRuntimeSettingsAsync(settingsDb) as IntakeSettings;
    } finally {
      await settingsDb.close();
    }
  });
  console.log(`[gmail-intake] settings: ${JSON.stringify(settings)}`);
  emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "config.loaded", message: "Runtime settings loaded", metadata: settings });

  console.log(`[gmail-intake] mode=${mode} labels=${JSON.stringify(cfg.labels)} max_emails=${cfg.maxEmails} lookback_days=${settings.emailLookbackDays} concurrency=${settings.concurrency}`);
  emailIntakeLogger.logEvent({ runId, level: "INFO", step: "provider.selected", message: "Provider selected", metadata: { provider: "gmail", mode, maxEmails: cfg.maxEmails, lookbackDays: settings.emailLookbackDays, concurrency: settings.concurrency } });

  let gmail: any;
  try {
    emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "credentials.check", message: "Checking Gmail OAuth credentials" });
    const { db: secretsDb, secretStore } = await localDependency("SecretStore", () => bootstrapLiveSecrets());
    try {
      gmail = await authenticate(secretStore, { providerTimeoutMs: args.providerTimeoutMs ?? undefined, ...deps.authenticateDeps });
    } finally {
      await secretsDb.close();
    }
    emailIntakeLogger.logEvent({ runId, level: "INFO", step: "credentials.check", message: "Credentials valid" });
  } catch (e: unknown) {
    emailIntakeLogger.logEvent({
      runId,
      level: "ERROR",
      step: "credentials.check",
      message: "Credential check failed",
      error: e,
      metadata: { failureClass: classifyGmailError(e), cause: e instanceof GmailRunError ? e.detail : describeCause(e) },
    });
    throw e;
  }

  // Checkpoint is a performance optimization only (skip re-fetching an
  // already-processed message), never the dedup authority — see the note
  // above appendPending/canonicalUrlIsDuplicate. The Gmail query itself
  // below always covers the full configured lookback window, so a message
  // missed during downtime is naturally recovered on the next cycle.
  type LearnedMap = Record<string, { count_seen: number; count_imported: number; first_seen: string; last_seen: string }>;
  const { checkpoint, learnedSenders } = await localDependency("intake queue/checkpoint (PostgreSQL)", async () => {
    const intakeDb = await openPipelineDriver(pipelineDbPathFor(cfg.pipelineFile));
    try {
      return {
        checkpoint: await gmailIntakeStore.loadCheckpointAsync(intakeDb) as Checkpoint,
        learnedSenders: await gmailIntakeStore.loadLearnedSendersAsync(intakeDb) as LearnedMap,
      };
    } finally {
      await intakeDb.close();
    }
  });
  const seenMessageIds = new Set(checkpoint.processed_message_ids ?? []);
  const learnedDomains = graduatedDomains(learnedSenders, cfg.learnedSenderThreshold);

  const resolvedLabels = await resolveLabelIds(gmail, cfg.labelPrefixes);
  console.log(
    `[gmail-intake] resolved label sublabels: ${resolvedLabels.length ? JSON.stringify(resolvedLabels) : "(none found — falling back to cfg.labels exact names)"}`,
  );
  if (learnedDomains.length) {
    console.log(
      `[gmail-intake] learned senders (graduated, >= ${cfg.learnedSenderThreshold} prior imports): ${JSON.stringify(learnedDomains)}`,
    );
  }

  // Built once from the senders known at the start of the run: a sender graduating now joins the next run.
  const query = buildQuery(cfg, resolvedLabels, learnedDomains, settings.emailLookbackDays);
  console.log(`[gmail-intake] gmail query: ${JSON.stringify(query)}`);
  emailIntakeLogger.logEvent({ runId, level: "DEBUG", step: "email.query.start", message: "Querying Gmail", metadata: { lookbackDays: settings.emailLookbackDays, maxEmails: cfg.maxEmails } });

  let messages: { id?: string }[] = [];
  try {
    const listed = await listMessagesToProcess(gmail, query, seenMessageIds, cfg.maxEmails);
    messages = listed.messages;
    console.log(`[gmail-intake] ${listed.matched} messages matched (${listed.alreadyProcessed} already processed, ${listed.toProcess} to process)`);
    if (listed.truncated) {
      console.error(`[gmail-intake] WARNING: listing truncated at ${cfg.maxEmails} new messages (or ${MAX_LIST_PAGES} pages); older matches were not reached this run and will be on the next one`);
      emailIntakeLogger.logEvent({ runId, level: "WARN", step: "email.query.truncated", message: "Gmail listing truncated", metadata: { matched: listed.matched, alreadyProcessed: listed.alreadyProcessed, toProcess: listed.toProcess, maxEmails: cfg.maxEmails } });
    }
    emailIntakeLogger.logEvent({ runId, level: "INFO", step: "email.query.result", message: "Gmail query complete", metadata: { matched: listed.matched, alreadyProcessed: listed.alreadyProcessed, toProcess: listed.toProcess, truncated: listed.truncated } });
  } catch (e: unknown) {
    emailIntakeLogger.logEvent({ runId, level: "ERROR", step: "email.query.result", message: "Gmail query failed", error: e });
    throw e;
  }

  const stats = {
    seen: 0, already_processed: 0, rejected_lifecycle: 0, no_job_link: 0,
    unresolved: 0, duplicate: 0, imported: 0, fetch_errors: 0,
  };
  const audit = (entry: Record<string, unknown>) => appendLog(entry, runId);
  const queueDb = dryRun ? null : await localDependency("intake queue (PostgreSQL)", () => openPipelineDriver(pipelineDbPathFor(cfg.pipelineFile)));
  let collected: Collected;
  try {
    const registry = buildEmailAdapterRegistry(cfg);
    const policy: FilingPolicy = { denylistKeywords: cfg.denylistKeywords, alertDomains: new Set([...cfg.senderAllowlistDomains, ...learnedDomains]) };
    const extraction: EmailExtractionOptions = {
      runId, dryRun, registry, pipelineFile: cfg.pipelineFile, resolveTimeoutMs: cfg.resolveTimeoutMs, audit, dependency: localDependency, stats, learnedSenders,
    };
    const drain = async (db: DbDriver) => {
      const drained = await drainEmailQueue(db, extraction, settings.concurrency);
      emailIntakeLogger.logEvent({ runId, level: "INFO", step: "message.process.result", message: "Queue drained by Opportunity Extraction", metadata: drained });
    };
    // Moves the finished mail into the "Scope" labels, before retention clears the payloads it classifies by. It never fails the run.
    const fileMail = async (db: DbDriver) => {
      const status = await fileProcessedMail(async () => {
        await ensureGmailFilingSchema(db);
        return { db, gmail, policy, readEnvelope: async (id) => envelopeOf(await fetchMessage(gmail, id)), concurrency: settings.concurrency };
      });
      emailIntakeLogger.logEvent({ runId, level: status.state === "ok" ? "INFO" : "WARN", step: "mailbox.filing", message: status.state === "ok" ? "Finished mail filed in Gmail" : "Finished mail was not filed in Gmail; reading is not affected", metadata: status });
      await writeFilingStatus(db, status).catch((e: unknown) => console.error(`[gmail-intake] WARNING: filing status not stored: ${describeCause(e)}`));
    };
    // The backlog of earlier runs is extracted before new messages are fetched, so the queue cannot keep growing.
    if (queueDb) await drain(queueDb);

    collected = await collectMessages({
      runId, gmail, messages, seenMessageIds, concurrency: settings.concurrency, stats, audit, queueDb,
      markProcessed: (id) => localDependency("intake checkpoint", async () => {
        if (!queueDb) return;
        await gmailIntakeStore.markMessageProcessedAsync(queueDb, id);
      }),
    });

    // The collector above only hands envelopes to the queue; Opportunity Extraction (adapter
    // registry, Story #193) then runs in this same job and its opportunities go through the legacy
    // dedup/write (the pre-Enrichment sink of Story #194).
    if (queueDb) {
      await drain(queueDb);
      await fileMail(queueDb);
      const retention = await applyIntakePayloadRetention(queueDb);
      emailIntakeLogger.logEvent({ runId, level: retention.anomaly ? "WARN" : "INFO", step: "queue.retention", message: retention.anomaly ? "intake_payload_retention_days was missing or invalid and was restored from its seed" : "Intake payload retention applied", metadata: retention });
    } else {
      await runWithConcurrency(collected.preview, settings.concurrency, ({ payload, providerHint }) => previewEmailItem(buildEmailQueueItem(payload, providerHint), extraction));
    }
  } finally {
    await queueDb?.close();
  }
  const { fetchAttempted, fetchErrors, newlyProcessedIds } = collected;

  // Individual messages may fail (they stay out of the checkpoint and are retried
  // next cycle), but a run that could fetch NONE of the messages it tried is a
  // failed run, never a "completed" one with nothing imported.
  if (fetchAttempted > 0 && stats.fetch_errors === fetchAttempted && fetchErrors.length > 0) {
    const firstFetchError = fetchErrors[0];
    throw new GmailRunError(firstFetchError.failureClass, `[gmail-intake] every message fetch failed (${stats.fetch_errors}/${fetchAttempted}): ${firstFetchError.detail}`, { cause: firstFetchError, detail: `all ${fetchAttempted} message fetches failed; first: ${firstFetchError.detail}` });
  }

  if (!dryRun) {
    checkpoint.processed_message_ids = [...new Set([...(checkpoint.processed_message_ids ?? []), ...newlyProcessedIds])].slice(-5000);
    checkpoint.last_run_iso = new Date().toISOString();
    await localDependency("intake checkpoint", async () => {
      const saveDb = await openPipelineDriver(pipelineDbPathFor(cfg.pipelineFile));
      try {
        await gmailIntakeStore.saveCheckpointAsync(saveDb, checkpoint);
        await gmailIntakeStore.saveLearnedSendersAsync(saveDb, learnedSenders);
      } finally {
        await saveDb.close();
      }
    });
  }

  console.log(`[gmail-intake] stats: ${JSON.stringify(stats)}`);
  console.log(`[gmail-intake] mode=${mode} — ${dryRun ? "checkpoint NOT advanced (dry-run)" : "checkpoint advanced"}`);
  console.log("[gmail-intake] audit log: gmail-intake-audit-YYYY-MM-DD.jsonl (canonical log directory)");
  emailIntakeLogger.logEvent({ runId, level: "INFO", step: "job.finish", message: "Email intake run complete", metadata: { mode, stats } });
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  // An exception outside every try/catch above (timer, event handler, stray promise)
  // is still reported with its class instead of dying as a bare "exit 1".
  const lastResort = (err: unknown) => process.exit(reportRunFailure(process.env.EMAIL_INTAKE_RUN_ID || emailIntakeLogger.generateRunId(), err));
  process.on("uncaughtException", lastResort);
  process.on("unhandledRejection", lastResort);
  main().then((code) => process.exit(code), lastResort);
}
