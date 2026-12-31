#!/usr/bin/env node

/**
 * scan.ts — Zero-token portal scanner with a plugin-based provider layer.
 *
 * Providers live in providers/*.mjs and are loaded at startup. Each provider
 * exports a default object with:
 *   - id: string — matched against `provider:` in portals.yml
 *   - detect(entry): {url}|null — optional auto-detection from careers_url
 *   - fetch(entry, ctx): [{title,url,company,location}] — required
 *
 * Files prefixed with _ are shared helpers (e.g. _http.mjs) and are never
 * loaded as providers. Adding a new HTTP/API source = drop a *.mjs into
 * providers/. Local executable parsers use `providers/local-parser.mjs` when
 * `parser.command` + `parser.script` are set in portals.yml.
 *
 * A tracked_companies entry can set `provider:` explicitly to bypass
 * URL-based auto-detection. The `transport:` field is reserved for future
 * transports — Phase A only ships the http transport.
 *
 * Zero Claude API tokens — pure HTTP + JSON.
 *
 * Usage:
 *   node src/scan/legacy-scan.ts                  # scan all enabled companies
 *   node src/scan/legacy-scan.ts --dry-run        # preview without writing files
 *   node src/scan/legacy-scan.ts --company Cohere # scan a single company
 *   node src/scan/legacy-scan.ts --verify         # Playwright-check each new URL; drop expired postings
 *   node src/scan/legacy-scan.ts --verify --headed-fallback  # retry anti-bot-blocked URLs in a headed browser (needs a display)
 *   node src/scan/legacy-scan.ts --verify --throttle          # jittered ~5-10s gap between checks (stay under rate limits)
 *   node src/scan/legacy-scan.ts --verify --throttle=8000     # custom base gap in ms (waits base..2*base)
 *   node src/scan/legacy-scan.ts --include-blacklisted        # let data/blacklist.md matches through (annotated)
 *   node src/scan/legacy-scan.ts --since 7                    # postings from the last 7 days
 *   node src/scan/legacy-scan.ts --posted-after 2026-07-01    # absolute lower bound on posting date
 *   node src/scan/legacy-scan.ts --posted-before 2026-08-01   # absolute upper bound on posting date
 *   node src/scan/legacy-scan.ts --rediscover-404             # re-verify tracked URLs that 404/410 (rides on --verify)
 *   node src/scan/legacy-scan.ts --help                       # print this usage block and exit
 */

import { fetchInLanes } from './fetch-lanes.ts';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { pathToFileURL, fileURLToPath } from 'url';
import path from 'path';
import { admitOrExit } from '../maintenance/state.ts';
import * as yaml from 'js-yaml';

// @ts-expect-error no .d.ts for this untyped .mjs lib
import { makeHttpCtx } from '../../providers/_http.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { buildTrustValidator } from '../../providers/_trust-validator.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { loadProviders, resolveProvider } from '../../providers/_registry.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { classifyFetchError } from './portal-verification.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { fingerprintText, findCrossListings } from './fingerprint.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { normalizeTextKey } from '../tracker/parse.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { normalizeCompany } from '../tracker/utils.mjs';
import { normalizeCompanyName } from '../matching/invite-match.ts';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { withPipelineLock } from '../pipeline/lock.mjs';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { flagValue, hasFlag, validateFlags } from '../../lib/cli-flags.mjs';
import { runtimeDatabaseTarget, type DbDriver } from '../db/driver.ts';
import type { Page } from 'playwright';
import {
  appendScanRunAsync,
  appendHealthEventsAsync,
  loadHealthEventsAsync,
  appendScanHistoryRowsAsync,
  readScanHistoryTextAsync,
  computeConsecutiveFailures,
  type HealthRecord,
  type ScanRunSummary,
} from '../scan-run-store.ts';
import { enrichPosting } from '../posting-enrichment.ts';
import { scanHistoryKey } from '../posting-identity.ts';
import {
  readText as readScanHistoryText,
  deriveDbPath as deriveScanHistoryDbPath,
  TSV_COLUMNS as TSV_COLUMNS_FOR_SCAN_HISTORY,
  parseTsvText as parseScanHistoryTsv,
// @ts-expect-error no .d.ts for this untyped .mjs lib
} from '../../lib/scan-history-store.mjs';
import { buildAtsQueueItem, type AtsEnvelopePayload } from '../ats-scan-envelope.ts';
import { askAiToReadCareerSite } from '../career-site/ask-ai.ts';
import type { PageContent } from '../extraction/page-content.ts';
import { enqueueIntakeItem, type NewIntakeItem } from '../intake-queue-store.ts';
import { claimAtsItems, completeAtsItems, type AtsCompletion } from '../opportunity-extraction-ats.ts';
import { applyIntakePayloadRetention } from '../intake-retention.ts';
import { AdapterRegistry, type ExtractionInput, type ExtractionOutput } from '../opportunity-extraction.ts';
import { createAtsEnvelopeAdapter, type AtsJobDetail } from '../extraction-adapters/ats-envelope.ts';
import { deriveDbPath as derivePipelineDbPath, openDriver } from '../lib/pipeline-db-path.ts';
import { listKnownApplicationsAsync, type KnownApplication } from '../lib/read/applications.ts';
import { listQueued } from '../posting-queue-store.ts';
import { systemDay, systemToday } from '../system-time.ts';

// ── Shared shapes ───────────────────────────────────────────────────

type Matcher = (lower: string) => boolean;

/**
 * A loosely-shaped section of portals.yml / profile.yml. The YAML is user
 * input, so every reader below validates the keys it consumes at the point of
 * use (that is the "malformed config must not crash the scan" contract).
 */
type ConfigSection = Record<string, unknown>;

/** Annualized compensation a provider may attach to an offer. */
export interface Salary {
  min?: number | null;
  max?: number | null;
  currency?: string | null;
  /** Only when the provider states the unit of the amounts; no provider does today, so it stays null (never guessed). */
  period?: string | null;
}

/**
 * A job as providers return it and as the scan pipeline enriches it
 * (trust score, fingerprint, ...). Providers are untyped .mjs plugins, so the
 * optional fields stay `unknown` and are narrowed where they are formatted.
 */
export interface ScanOffer {
  title: string;
  url: string;
  company: string;
  location?: unknown;
  postedAt?: unknown;
  salary?: Salary | null;
  description?: string;
  source?: string;
  fingerprint?: string | null;
  trustScore?: unknown;
  trustFlags?: unknown;
  note?: unknown;
  previousUrl?: string;
  [key: string]: unknown;
}

export interface ReApplyWindow {
  last_apply_date: string;
  same_role_days?: number;
  applied_to?: string[];
  cross_role_bucket?: string;
}
export type ReApplyWindows = Record<string, ReApplyWindow>;

/** One entry of portals.yml `tracked_companies` / `job_boards` (plus registry-discovered sources). */
interface PortalEntry {
  name?: unknown;
  enabled?: boolean;
  careers_url?: string;
  api?: string;
  provider?: string;
  _sourceRegistryId?: number;
  [key: string]: unknown;
}

/** The parts of portals.yml the scanner reads; each section is validated where it is consumed. */
interface PortalsConfig {
  tracked_companies?: unknown;
  job_boards?: unknown;
  title_filter?: ConfigSection | null;
  skip_tiers?: unknown;
  location_filter?: ConfigSection | null;
  max_posting_age_days?: unknown;
  salary_filter?: ConfigSection | null;
  trust_filter?: ConfigSection | null;
  content_filter?: ConfigSection | null;
  country_eligibility_filter?: ConfigSection | null;
  visa_filter?: ConfigSection | null;
  company_aliases?: unknown;
  scan_history?: { recheck_after_days?: unknown };
  portal_health_threshold?: unknown;
  [key: string]: unknown;
}

/** A provider plugin (providers/*.mjs): untyped modules, so only what the scanner reads is declared. */
interface ProviderModule {
  id: string;
  fetch(entry: unknown, ctx: unknown): Promise<unknown>;
  [key: string]: unknown;
}

/** A resolved scan target: the provider chosen for one portal entry. */
interface ScanTarget extends PortalEntry {
  name: string;
  _provider: ProviderModule;
  _isBoard: boolean;
}

/** One per-company failure recorded during the sweep; `kind` is set for fetch errors (see classifyFetchError). */
interface ScanError {
  company: string;
  error: string;
  kind?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A posting already known to the canonical model, as the dedup readers see it. */
interface KnownPosting { url: string | null; company: string; title: string }

/** A registry source row as `listEnabledSources` returns it. */
export interface RegistrySourceRow {
  id: number;
  companyName: string;
  provider: string;
  endpoint?: string | null;
  careersUrl?: string | null;
}

/**
 * Merges enabled registry sources into the portals.yml company list (mutates `companies`).
 *  - a source with no known provider or endpoint is skipped (it stays registered for re-detection);
 *  - a portals.yml entry that already carries an `api` or `provider` wins over a same-name source;
 *  - a same-name portals.yml entry that has neither (websearch-only) is completed with the registry's provider and
 *    endpoint, so an enabled source is never shadowed into the agent handoff (Issue #514);
 *  - any other source is appended.
 */
export function mergeRegistrySources(companies: PortalEntry[], dbSources: RegistrySourceRow[]): void {
  const byName = new Map<string, PortalEntry>();
  for (const c of companies) if (c && typeof c.name === 'string') byName.set(c.name.toLowerCase(), c);
  for (const src of dbSources) {
    if (src.provider === 'unknown' || !src.endpoint) continue;
    const key = src.companyName.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      if (existing.api || existing.provider || existing._sourceRegistryId != null) continue;
      existing.api = src.endpoint;
      existing.provider = src.provider;
      existing._sourceRegistryId = src.id;
      continue;
    }
    const entry: PortalEntry = {
      name: src.companyName,
      careers_url: src.careersUrl || src.endpoint,
      api: src.endpoint,
      provider: src.provider,
      _sourceRegistryId: src.id,
    };
    companies.push(entry);
    byName.set(key, entry);
  }
}

/** The sources the dedup readers consume; each defaults to empty. */
interface SeenSources {
  scanHistoryText?: string;
  /** Postings already in the canonical model (every lifecycle state): their URL and company/title seed the dedup keys. */
  postings?: KnownPosting[];
  /** Tracked applications, read from the canonical database (never from the generated applications.md). */
  applications?: KnownApplication[];
}

function runtimeScanDbTarget(): string {
  const explicit = process.env.SCOPE_SCAN_HISTORY_DB;
  return explicit?.trim() || runtimeDatabaseTarget(deriveScanHistoryDbPath(SCAN_HISTORY_PATH));
}

async function withRuntimeScanDb<T>(fn: (db: DbDriver) => Promise<T>): Promise<T> {
  const db = await openDriver(runtimeScanDbTarget());
  try { return await fn(db); } finally { await db.close(); }
}

async function readScanHistoryTextRuntime(): Promise<string> {
  return withRuntimeScanDb(async (db) => {
    let rendered = await readScanHistoryTextAsync(db);
    // Preserve the strangler self-heal: an empty DB imports the legacy TSV once, including isolated test/lane databases.
    if (rendered.count === 0 && existsSync(SCAN_HISTORY_PATH)) {
      await appendScanHistoryRowsAsync(db, parseScanHistoryTsv(readIfExists(SCAN_HISTORY_PATH)));
      rendered = await readScanHistoryTextAsync(db);
    }
    return rendered.text;
  });
}

try {
  const { config } = await import('dotenv');
  // quiet: dotenv's startup banner goes to stdout, which --json reserves for a
  // single JSON object (#1906).
  config({ quiet: true });
} catch {
  // dotenv is optional — fall back to process.env if not installed
}

const parseYaml = yaml.load;

// ── Config ──────────────────────────────────────────────────────────

const PORTALS_PATH = process.env.SCOPE_PORTALS || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}portals.yml`;
const PROFILE_PATH = process.env.SCOPE_PROFILE || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}config/profile.yml`;
// Overridable for the same reason the two inputs above are (#2271). A second
// search lane - a bridge/income track, a career-change track, a partner sharing
// the checkout - already gets its own portals.yml and profile, but without these
// two it still writes into the one inbox and the one dedup history. That is not
// just untidy: scan-history.tsv IS the dedup source, so a posting surfaced in
// lane A is silently counted as a duplicate in lane B and never shown at all.
const SCAN_HISTORY_PATH = process.env.SCOPE_SCAN_HISTORY || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}data/scan-history.tsv`;
const PIPELINE_PATH = process.env.SCOPE_PIPELINE || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}data/pipeline.md`;
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROVIDERS_DIR = path.join(APP_ROOT, 'providers');

// Ensure required directories exist (fresh setup). Stays literal: the paths that
// are NOT overridable still live here. The two that are need no equivalent -
// scan-history creates its own parent before writing, and the pipeline's parent
// is created by acquirePipelineLock, which runs before the first pipeline write.
// tests/scan-output-paths.test.ts pins that, so an override into a directory
// that does not exist yet keeps working if either of those changes.
mkdirSync('data', { recursive: true });

const CONCURRENCY = 10;

// Provider loading + routing live in providers/_registry.mjs so the portal
// health check (verify-portals.mjs) can reuse the exact same layer without
// importing this module.

// ── Title filter ────────────────────────────────────────────────────

// Compile a lowercased keyword into a matcher. Short all-letter acronyms
// (2-3 chars: cfo, coo, sdr, bdr, gsi…) match on WORD BOUNDARIES so "COO" no
// longer matches "Coordinator", "SDR" no longer matches anything mid-word, etc.
// Multi-word phrases and keywords containing non-letters (".NET", "SAP ",
// "L&D") keep fast, permissive substring matching.
export function compileKeyword(kw: string): Matcher {
  if (/^[a-z]{2,3}$/.test(kw)) {
    const re = new RegExp(`\\b${kw}\\b`);
    return (lower: string) => re.test(lower);
  }
  return (lower: string) => lower.includes(kw);
}

// An AND-group: " + " (whitespace-delimited) between terms means EVERY term
// must appear in the title, in any order. `title_filter.positive` is otherwise
// matched by compileKeyword — a plain substring, EXCEPT for a 2-3 letter
// keyword ("AI", "ML", "VP"), which is anchored on word boundaries so it
// cannot hit inside another word. Either way an entry expresses one exact
// spelling and nothing else, and real titles vary in separator and word order:
//
//   "Director of Engineering" misses  Director - Software Engineering
//                                     Director Engineering (Mobile Platform)
//                                     Senior Director, Platform Engineering
//
// The combinations are {level} x {, - of none} x {optional domain word}: no
// hand-maintained list of literal spellings converges, and every miss is
// silent — the summary reports one "filtered by title" count that cannot tell
// a well-tuned filter from a leaking one (#2544).
//
// The separator REQUIRES surrounding whitespace on purpose. A bare split('+')
// would turn the perfectly ordinary keyword "C++" into "c", which matches
// almost every title — trading a silent drop for a silent flood.
const AND_SEPARATOR = /\s+\+\s+/;

/**
 * Compile one `positive` entry into a matcher.
 *
 * Entries without " + " keep their exact previous behaviour, so existing
 * configs are unaffected.
 *
 * @param {string} keyword - already trimmed and lowercased.
 * @returns {(lower: string) => boolean}
 */
export function compilePositiveKeyword(keyword: string): Matcher {
  if (!AND_SEPARATOR.test(keyword)) return compileKeyword(keyword);
  const terms = keyword.split(AND_SEPARATOR).map(t => t.trim()).filter(Boolean);
  if (terms.length === 0) return compileKeyword(keyword);
  // Each term keeps compileKeyword's own rule, so a short term like "vp" is
  // still matched on a word boundary and cannot hit "vp" inside another word.
  const matchers = terms.map(compileKeyword);
  return (lower: string) => matchers.every(m => m(lower));
}

export function buildTitleFilter(titleFilter?: ConfigSection | null): (title: string) => boolean {
  // Normalize defensively: a malformed title_filter (a null, numeric, or otherwise
  // non-string entry in the YAML) must not crash the scan via k.toLowerCase().
  const normalize = (arr: unknown, compile: (kw: string) => Matcher): Matcher[] => (Array.isArray(arr) ? arr : [])
    .filter((k): k is string => typeof k === 'string')
    .map(k => k.trim().toLowerCase())
    .filter(k => k.length > 0)
    .map(compile);
  // AND-groups are a POSITIVE-side feature only. On the negative side an entry
  // is a veto, and " + " there would read as "reject when both appear", which
  // is a different and much easier thing to write as two entries.
  const positive = normalize(titleFilter?.positive, compilePositiveKeyword);
  const negative = normalize(titleFilter?.negative, compileKeyword);

  return (title: string) => {
    const lower = (title || '').toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(m => m(lower));
    const hasNegative = negative.some(m => m(lower));
    return hasPositive && !hasNegative;
  };
}

// Compiled-matcher cache for matchedTitleKeywords(), keyed by the
// `title_filter.positive` array reference. The scan loop calls this once per
// job with the same titleFilter config object, so caching avoids recompiling
// every keyword (compileKeyword()) on every single job.
const compiledPositiveCache = new WeakMap<unknown[], { raw: string; match: Matcher }[]>();

function compiledPositiveMatchers(positiveList: unknown[]): { raw: string; match: Matcher }[] {
  const cached = compiledPositiveCache.get(positiveList);
  if (cached) return cached;
  const compiled = positiveList
    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    .map(k => ({ raw: k, match: compilePositiveKeyword(k.trim().toLowerCase()) }));
  compiledPositiveCache.set(positiveList, compiled);
  return compiled;
}

// Returns the raw (as-written in portals.yml) `title_filter.positive` keywords
// that matched a given title — used to scope `content_filter.by_title_keyword`
// overrides to only the categories that opted into a stricter content check.
export function matchedTitleKeywords(title: string, titleFilter?: ConfigSection | null): string[] {
  const raw = Array.isArray(titleFilter?.positive) ? titleFilter.positive : [];
  const lower = (title || '').toLowerCase();
  return compiledPositiveMatchers(raw)
    .filter(({ match }) => match(lower))
    .map(({ raw: kw }) => kw);
}

// ── Location filter ─────────────────────────────────────────────────
// Optional. If `location_filter` is absent from portals.yml, all locations pass.
// Semantics (case-insensitive substring, in this order):
//   - Empty / whitespace-only / non-string location → pass (don't penalize
//     missing or malformed provider data)
//   - `block_hard` matches → reject (the only tier `always_allow` cannot
//     override; for country-level terms that are never a false rejection)
//   - `always_allow` matches → pass (takes precedence over `block` — lets a
//     multi-location string like "Remote, Belgium or France" through because
//     the home region is an option, even though "france" is blocked)
//   - `block` matches → reject
//   - `allow` empty → pass (already cleared block)
//   - `allow` non-empty → must match at least one keyword, OR the TITLE carries
//     an explicit remote marker (see titleSignalsRemote below)

// Normalize a keyword list from portals.yml: tolerates a bare string
// (wrapped to a 1-item array), null/undefined (→ []), and non-string
// entries (filtered out). Survivors are lowercased, trimmed, and any
// resulting empty strings are dropped — an empty keyword would otherwise
// match every location via String.includes(''), silently bypassing the
// other tiers.
function normalizeKeywordList(value: unknown): string[] {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr
    .filter((k): k is string => typeof k === 'string')
    .map(k => k.toLowerCase().trim())
    .filter(Boolean);
}

// Compile a location keyword into a word-boundary matcher.
//
// Plain String.includes() is wrong for location keywords because country and
// city names are prefixes of unrelated US place names. The motivating bug:
// blocking "india" also rejected "Indian Head, MD", "Indiana", and
// "Indianapolis" — real US locations, silently dropped from every scan.
// Likewise "china" would swallow "Chinatown" and "uk -" would swallow "Truck -".
//
// Lookarounds rather than \b so keywords that begin or end with punctuation
// (", IND", "UK -") still anchor correctly — \b is defined relative to word
// characters and behaves surprisingly at a punctuation edge.
// Note: distinct from compileKeyword() above, which serves the *title* filter and
// only boundary-anchors 2-3 letter acronyms. Location keywords need boundaries on
// every keyword, so they get their own compiler rather than changing title-matching
// behaviour. Returns a predicate, mirroring compileKeyword()'s shape.
function compileLocationKeyword(keyword: string): Matcher {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startsWord = /[a-z0-9]/.test(keyword[0]);
  const endsWord = /[a-z0-9]/.test(keyword[keyword.length - 1]);
  const prefix = startsWord ? '(?<![a-z0-9])' : '';
  const suffix = endsWord ? '(?![a-z0-9])' : '';
  const re = new RegExp(`${prefix}${escaped}${suffix}`);
  return (lower: string) => re.test(lower);
}

function compileLocationKeywordList(value: unknown) {
  return normalizeKeywordList(value).map(compileLocationKeyword);
}

// Some providers report a rolled-up display string ("5 Locations", "2 Locations")
// while the canonical URL still names the real primary location. Workday is the
// common case: .../job/Hyderabad-Telangana-India/Network-Engineer_R-65193-1 shows
// up as "5 Locations", so no `block` keyword can ever match the location field.
// Recover that signal by reading the path segment right after `/job/`.
//
// Deliberately narrow: only the post-`/job/` segment is inspected, never the whole
// URL. Scanning the full URL would match company slugs and ATS subdomains by
// accident (a "china" or "india" substring inside an unrelated path). Providers
// without the `/job/{location}/` convention (Greenhouse, Lever, Ashby) yield no
// hint and keep their previous behaviour exactly.
export function locationHintFromUrl(url: unknown): string {
  if (typeof url !== 'string' || url.trim() === '') return '';
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return '';
  }
  const segments = pathname.split('/').filter(Boolean);
  const jobIdx = segments.lastIndexOf('job');
  if (jobIdx === -1 || jobIdx === segments.length - 1) return '';
  let segment = segments[jobIdx + 1];
  try {
    segment = decodeURIComponent(segment);
  } catch {
    // Malformed percent-encoding — fall back to the raw segment.
  }
  // "Hyderabad-Telangana-India" → "hyderabad telangana india" so multi-word
  // block keywords like "united arab emirates" can still match.
  return segment.replace(/[-_+]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

// Some ATSs report the hiring office as the location even when the role is
// remote, and state the remoteness in the TITLE instead: Radancy/TalentBrew
// tenants return bare "City, State" strings, so
//   "Program Manager - Remote"  ->  location "Las Vegas, Nevada"
// An `allow` list written in country/region terms ("united states", "remote")
// then rejects a genuinely remote US role. Live measurement on
// careers.unitedhealthgroup.com: 14 PM-family postings, 0 passed `allow`,
// 5 of them said "Remote" outright in the title.
//
// Only an unambiguous work-arrangement marker counts. A bare /remote/ test
// would admit domain compounds — "Remote Sensing Program Manager" is an
// on-site GIS role, and Esri (a tracked company) posts exactly those. So
// "remote" must be followed by end-of-string, a non-letter (")", ",", "-"),
// or " in …" as in "Remote in MO" — never by another word, which is what makes
// "remote sensing" / "remote monitoring" compounds.
export const REMOTE_TITLE_RE = /(?<![a-z])remote(?=$|\s*[^a-z\s]|\s+in\b)/;

// …and a negation before the word has to lose, which the marker regex alone
// cannot see: in "Non-Remote" / "Not Remote" the delimiter clears the lookbehind
// and the trailing position clears the lookahead, so an explicitly on-site role
// would bypass a non-empty `allow` list — the exact opposite of the intent.
// The separator class must be at least as broad as the marker's own delimiter
// lookahead, or the guard is trivially sidestepped. An ASCII-only `[\s-]*` let
// every non-ASCII dash through — "Non–Remote" (en dash), "Non‑Remote"
// (non-breaking hyphen), em dash, figure dash and minus all still read as
// remote. `[^a-z]*` matches the marker's breadth: it spans any run of
// non-letters, so no punctuation variant can slip between the negation and the
// word.
// It cannot over-reach, because it never crosses a letter: in "Nonprofit
// Program Manager - Remote" the run after "non" starts with "profit", so the
// negation cannot reach "remote". Same for "Not-for-Profit … - Remote",
// "Nordic … - Remote", "Notary … - Remote".
// A negation anywhere in the title disqualifies it. Over-rejecting here is the
// safe direction: this tier only ever *rescues* a posting, so a false negative
// restores the previous behavior while a false positive admits an on-site role.
export const REMOTE_NEGATED_RE = /\b(?:non|not|no)[^a-z]*remote/;

/** @param {unknown} title @returns {boolean} whether the title marks the role remote. */
export function titleSignalsRemote(title: unknown): boolean {
  if (typeof title !== 'string' || title.trim() === '') return false;
  const lower = title.toLowerCase();
  if (REMOTE_NEGATED_RE.test(lower)) return false;
  return REMOTE_TITLE_RE.test(lower);
}

// `url` and `title` are optional. Callers that omit them get the original
// location-only semantics, which is what the existing unit tests exercise.
export function buildLocationFilter(locationFilter?: ConfigSection | null): (location?: unknown, url?: unknown, title?: unknown) => boolean {
  if (!locationFilter) return () => true;
  const alwaysAllow = compileLocationKeywordList(locationFilter.always_allow);
  const allow = compileLocationKeywordList(locationFilter.allow);
  const block = compileLocationKeywordList(locationFilter.block);
  const blockHard = compileLocationKeywordList(locationFilter.block_hard);

  return (location?: unknown, url?: unknown, title?: unknown) => {
    const lower = typeof location === 'string' ? location.trim().toLowerCase() : '';
    const hint = locationHintFromUrl(url);
    // Nothing to judge on either field → pass (don't penalize missing data).
    if (lower === '' && hint === '') return true;
    const matches = (m: Matcher) => (lower !== '' && m(lower)) || (hint !== '' && m(hint));
    // `block_hard` is the ONE tier always_allow cannot override. It exists because
    // a European city name can be a whole word inside a non-European location, so
    // word-boundary matching (#2087) does not catch it and always_allow's
    // unconditional win silently discards the user's own block entry:
    //
    //   "Porto Alegre, Rio Grande do Sul, Brazil"  always_allow "Porto" beats block "Brazil"
    //   "USA - New York - Malta"                   always_allow "Malta" beats block "USA"
    //
    // Both configs already listed the country under `block`. Plain `block` cannot
    // be promoted wholesale — always_allow was added in #650 precisely so a
    // multi-location posting survives one blocked city ("Stockholm · London ·
    // Madrid" must not die on a London entry) — so the user marks the entries
    // that are country-level and therefore never a false rejection. Opt-in and
    // additive: a config without `block_hard` behaves exactly as before.
    if (blockHard.length > 0 && blockHard.some(matches)) return false;
    // always_allow still wins over block, and may be satisfied by either field:
    // a genuinely US role whose display string says "United States" is never
    // rejected because of what its URL happens to contain.
    if (alwaysAllow.length > 0 && alwaysAllow.some(matches)) return true;
    if (block.length > 0 && block.some(matches)) return false;
    if (allow.length === 0) return true;
    if (allow.some(matches)) return true;
    // Last resort only. Deliberately placed AFTER `block` so a remote title can
    // never rescue a blocked location — "Program Manager - Remote" in Bengaluru
    // stays rejected. This widens `allow`, never `block`.
    return titleSignalsRemote(title);
  };
}

// ── Posting-age filter ──────────────────────────────────────────────
// Optional opt-in. If `max_posting_age_days` is absent (or not a positive
// integer) in portals.yml, every offer passes. An offer is skipped only when
// the provider supplied a postedAt (epoch ms) AND it is older than N days.
// Offers with no date always pass — same "don't penalize missing data"
// convention as the location filter. `now` is injectable for deterministic tests.
export function buildPostingAgeFilter(maxAgeDays: unknown, now = Date.now()): (postedAt?: unknown) => boolean {
  const max = Number(maxAgeDays);
  if (!Number.isInteger(max) || max <= 0) return () => true;
  const cutoff = now - max * 24 * 60 * 60 * 1000; // N days in ms, subtracted from now
  return (postedAt: unknown) => {
    if (typeof postedAt !== 'number' || !Number.isFinite(postedAt)) return true;
    return postedAt >= cutoff;
  };
}

// ── Posted-date lower bound (shared by the filter and the early-stop) ──
// --posted-after states a lower bound absolutely; --since <days> states the
// same thing relatively. They AND together with each other and with
// max_posting_age_days, so the NEWEST bound is what actually decides
// eligibility. Both consumers must agree on it: the downstream filter and the
// provider early-stop hint. Kept as one function so they cannot drift.

/**
 * Parse and validate `--since <days>` from an argv slice.
 *
 * Shared by scan.ts and scan-ats-full.ts so ONE flag name cannot mean two
 * different things. scan-ats-full.ts used `Number(valueOf('--since')) || 3`,
 * which silently swallowed every malformed operand: `--since abc` and
 * `--since 0` both became 3 (the user believes they scanned the window they
 * typed), `--since -5` produced a cutoff in the FUTURE so nothing was ever
 * eligible (indistinguishable from "no new postings"), and `--since 1e400`
 * became Infinity → an -Infinity cutoff, i.e. no window at all (#2498).
 *
 * Returns the day count, or null when the flag is absent — the DEFAULT is the
 * caller's to choose (scan.ts: no bound; scan-ats-full.ts: 3 days), only the
 * validation is shared. `error` is a ready-to-print message; callers print and
 * exit rather than this throwing, so both CLIs fail the same way.
 *
 * @param {string[]} args - argv slice.
 * @returns {{days: number|null, error: string|null}}
 */
export function parseSinceDays(args: string[]): { days: number | null; error: string | null } {
  // Every occurrence is collected, not just the first match of either form:
  // picking one and ignoring the rest means `--since=7 --since` succeeds while
  // an occurrence with no value goes unread.
  const occurrences = args.filter((a: string) => a === '--since' || a.startsWith('--since='));
  if (occurrences.length > 1) {
    return { days: null, error: `--since given ${occurrences.length} times; pass it once` };
  }
  if (occurrences.length === 0) return { days: null, error: null };
  const occ = occurrences[0];
  const next = args[args.indexOf('--since') + 1];
  const raw = occ.startsWith('--since=')
    ? occ.slice('--since='.length)
    : (next != null && !next.startsWith('--') ? next : null);
  const n = raw == null || raw === '' ? NaN : Number(raw);
  // Number.isFinite also rejects Infinity and 1e309, which pass a bare `> 0`
  // test and would yield an -Infinity cutoff (i.e. silently no window).
  if (!Number.isFinite(n) || n <= 0) {
    return { days: null, error: `--since expects a positive number of days, got ${raw == null || raw === '' ? '(no value)' : `"${raw}"`}` };
  }
  // Finite and positive is not enough: 1e300 days lands outside the ±8.64e15ms
  // range a Date can represent, so the derived cutoff is an Invalid Date and
  // toISOString() throws. Reject it here rather than let it surface as an
  // unhandled "Invalid time value" mid-scan.
  if (Number.isNaN(new Date(Date.now() - n * 86_400_000).getTime())) {
    return { days: null, error: `--since ${raw} is too large to express as a date` };
  }
  return { days: n, error: null };
}

/**
 * Collapse --posted-after and --since into a single absolute lower bound.
 *
 * @param {string|null} postedAfter - YYYY-MM-DD from --posted-after, or null.
 * @param {number|null} sinceDays - Positive day count from --since, or null.
 * @param {number} [now] - Injectable clock for tests.
 * @returns {string|null} YYYY-MM-DD, the newer of the two, or null if neither.
 */
export function resolveEffectiveAfter(postedAfter: string | null | undefined, sinceDays: number | null | undefined, now = Date.now()): string | null {
  // Truncating --since to a date rather than an exact timestamp makes it
  // marginally more permissive, which is the safe direction for a bound that
  // also stops pagination.
  // Guarded rather than assumed valid: this is exported and unit-tested, so it
  // must not throw for any input. A day count large enough to push the cutoff
  // outside the representable Date range yields an Invalid Date, and
  // toISOString() would throw RangeError on it.
  const cutoff = typeof sinceDays === 'number' && Number.isFinite(sinceDays) && sinceDays > 0 ? new Date(now - sinceDays * 86_400_000) : null;
  const sinceIso = cutoff && !Number.isNaN(cutoff.getTime())
    ? systemDay(cutoff) // the operational calendar day (configured project timezone) of the cutoff instant
    : null;
  return [postedAfter, sinceIso].filter((x): x is string => !!x).reduce<string | null>((a, b) => (a !== null && a > b ? a : b), null);
}

/**
 * The oldest posting the filters would still accept — the early-stop floor.
 *
 * Stopping pagination any NEWER than this would leave eligible postings
 * unfetched, which is the one thing the optimisation must never do. Returns
 * null when no CLI window is active: max_posting_age_days constrains the floor
 * but must not by itself switch early stopping on for configs that never asked.
 *
 * @param {string|null} effectiveAfter - Output of resolveEffectiveAfter.
 * @param {*} maxAgeDays - config.max_posting_age_days (may be absent/invalid).
 * @param {number} [now] - Injectable clock for tests.
 * @returns {number|null} Epoch ms floor, or null to disable early stopping.
 */
export function resolveEarlyStopMs(effectiveAfter: unknown, maxAgeDays: unknown, now = Date.now()) {
  if (!effectiveAfter) return null;
  const max = Number(maxAgeDays);
  const ageFloor = Number.isInteger(max) && max > 0 ? now - max * 86_400_000 : -Infinity;
  return Math.max(Date.parse(`${effectiveAfter}T00:00:00Z`), ageFloor);
}

// ── Absolute posted-date filter ─────────────────────────────────────
// CLI-only (--posted-after / --posted-before), unlike the config-driven
// relative max_posting_age_days above. Both bounds optional and inclusive
// (before is treated as end-of-day). A job with no postedAt always passes —
// same "don't penalize missing data" convention as buildPostingAgeFilter.
export function buildPostedDateFilter(afterIso: string | null | undefined, beforeIso: string | null | undefined): (postedAt?: unknown) => boolean {
  const afterMs = afterIso ? Date.parse(afterIso) : NaN;
  const beforeMs = beforeIso ? Date.parse(`${beforeIso}T23:59:59.999Z`) : NaN;
  const hasAfter = Number.isFinite(afterMs);
  const hasBefore = Number.isFinite(beforeMs);
  if (!hasAfter && !hasBefore) return () => true;
  return (postedAt: unknown) => {
    if (typeof postedAt !== 'number' || !Number.isFinite(postedAt)) return true;
    if (hasAfter && postedAt < afterMs) return false;
    if (hasBefore && postedAt > beforeMs) return false;
    return true;
  };
}

// ── Content filter ──────────────────────────────────────────────────
// Optional. If `content_filter` is absent from portals.yml, all jobs pass.
// Filters on the job DESCRIPTION text to separate same-titled roles with
// different stacks (a "Software Engineer" listing that mentions "PHP" vs one
// that mentions "Rust"). Semantics (case-insensitive substring, in order):
//   - Empty / whitespace-only / non-string description → PASS. The scanner is
//     zero-token and only sees descriptions a provider already returns in its
//     list payload; providers without one must never be silently dropped.
//   - any `negative` keyword present → reject
//   - `positive` empty → pass (already cleared negatives)
//   - `positive` non-empty → at least one keyword must be present
//
// `content_filter.by_title_keyword` (optional): scopes a stricter positive/
// negative pair to only the jobs whose title matched a specific
// `title_filter.positive` keyword, so e.g. an "AI Engineer" title-match can
// require the description to actually mention a concrete AI tool, without
// that requirement leaking onto unrelated categories like "Instructional
// Designer". When one or more of a job's matched title keywords has an
// override, the overrides govern (any override passing is enough); the
// global `positive`/`negative` pair is the fallback for jobs whose matched
// keyword(s) have no override entry.
//
// Provider support: only providers whose list API ships the description for
// free (no extra per-job request, which would break the zero-token design)
// populate `job.description`. Lever (`descriptionPlain`) does today; others
// leave it empty and therefore always pass this filter.

export function buildContentFilter(contentFilter?: ConfigSection | null): (description?: string | null, matchedKeywords?: unknown[]) => boolean {
  if (!contentFilter) return () => true;
  const positive = normalizeKeywordList(contentFilter.positive);
  const negative = normalizeKeywordList(contentFilter.negative);

  const byTitleKeyword = new Map<string, { positive: string[]; negative: string[] }>();
  if (contentFilter.by_title_keyword && typeof contentFilter.by_title_keyword === 'object' && !Array.isArray(contentFilter.by_title_keyword)) {
    for (const [kw, rule] of Object.entries(contentFilter.by_title_keyword)) {
      if (typeof kw !== 'string' || !kw.trim()) continue;
      byTitleKeyword.set(kw.trim().toLowerCase(), {
        positive: normalizeKeywordList(rule?.positive),
        negative: normalizeKeywordList(rule?.negative),
      });
    }
  }

  return (description?: string | null, matchedKeywords: unknown[] = []) => {
    if (typeof description !== 'string' || description.trim() === '') return true;
    const lower = description.toLowerCase();

    const overrides = matchedKeywords
      .filter((k): k is string => typeof k === 'string')
      .map(k => byTitleKeyword.get(k.trim().toLowerCase()))
      .filter((r): r is { positive: string[]; negative: string[] } => r !== undefined);

    if (overrides.length > 0) {
      return overrides.some(rule => {
        if (rule.negative.length > 0 && rule.negative.some(k => lower.includes(k))) return false;
        if (rule.positive.length === 0) return true;
        return rule.positive.some(k => lower.includes(k));
      });
    }

    if (negative.length > 0 && negative.some(k => lower.includes(k))) return false;
    if (positive.length === 0) return true;
    return positive.some(k => lower.includes(k));
  };
}

// ── Country-eligibility filter (#2093) ──────────────────────────────
// Optional, opt-in. If `country_eligibility_filter` is absent from
// portals.yml, all jobs pass — byte-identical to pre-#2093 behavior.
//
// Problem it solves: `location_filter` only reads the ATS provider's
// STRUCTURED location field (e.g. "Remote"), which many US companies use
// identically regardless of actual country eligibility. The real
// restriction — "US-based candidates only" vs. "US or Canada eligible" —
// often lives only in the JD DESCRIPTION body text, which this filter reads
// (same field `content_filter` already reads — `job.description`).
//
// Semantics (case-insensitive substring), mirroring location_filter's
// "don't penalize missing data" discipline exactly:
//   - Candidate's own `location.country` (config/profile.yml) is "United
//     States" → always pass, unconditionally. An exclusionary "US only"
//     phrase can never legitimately block a US-based candidate, so the
//     filter no-ops entirely rather than special-casing every keyword check.
//   - Empty / whitespace-only / non-string description → pass (no signal).
//   - No `exclusionary` phrase matched → pass (ambiguous stays ambiguous,
//     never guessed — this also means an `inclusive`-only match with no
//     exclusionary wording present is a no-op pass, same as having no
//     signal at all).
//   - `exclusionary` phrase matched AND an `inclusive` phrase is also
//     present → pass (the posting explicitly widens eligibility).
//   - `exclusionary` phrase matched AND the candidate's own country is
//     literally named in the JD text (e.g. a Canadian candidate scanning a
//     posting that separately mentions "Canada" elsewhere) → pass.
//   - `exclusionary` phrase matched, no `inclusive` phrase, and the
//     candidate's own country isn't named → reject.
//
// Config shape (portals.yml):
//   country_eligibility_filter:
//     exclusionary: ["must be located in the united states", ...]
//     inclusive: ["united states or canada", "north america", ...]
//
// Kept as a sibling block to `content_filter` rather than folded into its
// positive/negative shape: this filter cross-references
// `config/profile.yml`'s `location.country` and has its own three-way
// exclusionary/inclusive/candidate-country-named semantics, which doesn't
// fit content_filter's simpler two-list reject/require shape.

export function buildCountryEligibilityFilter(countryEligibilityFilter?: ConfigSection | null, candidateCountry?: unknown): (description?: string | null) => boolean {
  if (!countryEligibilityFilter) return () => true;

  const candidateCountryLower = typeof candidateCountry === 'string'
    ? candidateCountry.toLowerCase().trim()
    : '';

  // A "US-based candidates only" restriction can never legitimately exclude
  // a candidate who is themselves US-based — no-op the whole filter rather
  // than relying on the literal-country-name check below (which would miss
  // phrasing like "US-based candidates only" that never spells out "united
  // states").
  if (candidateCountryLower === 'united states') return () => true;

  const exclusionary = normalizeKeywordList(countryEligibilityFilter.exclusionary);
  const inclusive = normalizeKeywordList(countryEligibilityFilter.inclusive);

  return (description?: string | null) => {
    if (typeof description !== 'string' || description.trim() === '') return true;
    const lower = description.toLowerCase();

    if (exclusionary.length === 0) return true;
    if (!exclusionary.some(k => lower.includes(k))) return true;
    if (inclusive.length > 0 && inclusive.some(k => lower.includes(k))) return true;
    if (candidateCountryLower && lower.includes(candidateCountryLower)) return true;

    return false;
  };
}

// ── Visa / work-authorization filter ────────────────────────────────
// Optional. If `visa_filter` is absent (or `enabled: false`), all jobs pass.
// Surfaces roles that sponsor a work visa (H-1B / H-1B1 / O-1 for the US, plus
// the generic "visa sponsorship" wording) and drops roles that explicitly
// refuse sponsorship. Like content_filter it reads the job DESCRIPTION text, so
// it only has signal for providers whose list API ships a description (Lever
// today); jobs without one fall back to the require_mention rule below.
//
// Semantics (case-insensitive substring):
//   - any `negative` keyword present → reject (an explicit "no sponsorship")
//   - require_mention: false (default) → after clearing negatives, PASS —
//     including jobs with no description. Use this to only weed out the
//     explicit rejections while keeping everything unstated.
//   - require_mention: true → keep only jobs whose description contains at least
//     one `positive` keyword; a missing/empty description is rejected. Use this
//     to surface *only* postings that actively advertise sponsorship.
//
// `positive` / `negative` default to a curated US-sponsorship vocabulary when
// omitted, so `visa_filter: { enabled: true }` works out of the box; supplying
// either list overrides that default.

export const DEFAULT_VISA_POSITIVE = [
  'visa sponsorship',
  'sponsor a visa',
  'sponsor visas',
  'will sponsor',
  'sponsorship available',
  'sponsorship is available',
  'eligible for sponsorship',
  'provide sponsorship',
  'offer sponsorship',
  'immigration support',
  'h-1b',
  'h1b',
  'h-1b1',
  'h1b1',
  'o-1 visa',
];

export const DEFAULT_VISA_NEGATIVE = [
  'no visa sponsorship',
  'no sponsorship',
  'without sponsorship',
  'unable to sponsor',
  'not able to sponsor',
  'cannot sponsor',
  'do not sponsor',
  'does not sponsor',
  'not offer sponsorship',
  'not provide sponsorship',
  'sponsorship is not available',
  'sponsorship not available',
  'not offer visa sponsorship',
];

export function buildVisaFilter(visaFilter?: ConfigSection | null): (description?: string | null) => boolean {
  if (!visaFilter || visaFilter.enabled === false) return () => true;
  const positive = visaFilter.positive != null
    ? normalizeKeywordList(visaFilter.positive)
    : DEFAULT_VISA_POSITIVE.slice();
  const negative = visaFilter.negative != null
    ? normalizeKeywordList(visaFilter.negative)
    : DEFAULT_VISA_NEGATIVE.slice();
  const requireMention = visaFilter.require_mention === true;

  return (description?: string | null) => {
    const hasText = typeof description === 'string' && description.trim() !== '';
    if (!hasText) return !requireMention;
    const lower = description.toLowerCase();
    if (negative.length > 0 && negative.some(k => lower.includes(k))) return false;
    if (!requireMention) return true;
    if (positive.length === 0) return true;
    return positive.some(k => lower.includes(k));
  };
}

// ── Salary filter ───────────────────────────────────────────────────
// Optional. If `salary_filter` is absent from portals.yml, all salaries pass.
// Semantics:
//   - min/max are annual compensation filters (use annualized values)
//   - max: 0 means "no upper limit"
//   - If no salary data exists on a job, it passes (conservative behavior)
//   - If both currencies are known and mismatch (e.g., USD filter, EUR job), it fails
//   - Partial ranges (min only or max only) work correctly via overlap logic
// Uses null-safe checks (!= null, ??) to preserve 0 values correctly.

export function buildSalaryFilter(salaryFilter?: ConfigSection | null): (salary?: Salary | null) => boolean {
  if (!salaryFilter) return () => true;

  // Coerce and validate bounds — malformed YAML must not silently mis-filter
  const min = Number(salaryFilter.min ?? 0);
  const max = Number(salaryFilter.max ?? 0);
  const filterCurrency = String(salaryFilter.currency || '').trim().toUpperCase();

  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < 0) {
    console.error('Warning: salary_filter.min/max must be non-negative numbers — salary filter disabled');
    return () => true;
  }
  if (max > 0 && min > max) {
    console.error('Warning: salary_filter.min cannot exceed salary_filter.max — salary filter disabled');
    return () => true;
  }

  // If both min and max are 0, no filtering applied
  if (min === 0 && max === 0) return () => true;

  return (salary?: Salary | null) => {
    // If no salary data exists, pass (conservative - many providers don't expose salary)
    if (!salary) return true;

    const jobMin = salary.min ?? salary.max ?? null;
    const jobMax = salary.max ?? salary.min ?? null;

    // If we have no usable salary values, pass conservatively
    if (jobMin == null && jobMax == null) return true;

    // Currency handling - reject only if BOTH currencies exist and mismatch
    const jobCurrency = (salary.currency || '').trim().toUpperCase();
    if (filterCurrency && jobCurrency && filterCurrency !== jobCurrency) {
      return false;
    }

    // Range overlap logic - reject ONLY if job is completely outside filter range
    // Job entirely below user minimum
    if (min > 0 && jobMax != null && jobMax < min) {
      return false;
    }
    // Job entirely above user maximum
    if (max > 0 && jobMin != null && jobMin > max) {
      return false;
    }

    // Otherwise pass (overlap exists or no valid range to compare)
    return true;
  };
}

export function companyMatch(jobCompany: string, windowCompany: string) {
  // Unicode-aware (#2393 family): the [a-z0-9] strip this used to carry erased
  // non-Latin scripts outright, so 株式会社アカネ and 合同会社ゾロ both cleaned
  // to '' and the equality check below reported two unrelated companies as the
  // same one. The empty guard is part of the fix, not decoration — "no usable
  // signal on either side" must never read as "identical".
  const c1NoSpaces = normalizeTextKey(jobCompany);
  const c2NoSpaces = normalizeTextKey(windowCompany);
  if (c1NoSpaces && c1NoSpaces === c2NoSpaces) return true;

  const c1WithSpaces = normalizeTextKey(jobCompany, ' ');
  const c2WithSpaces = normalizeTextKey(windowCompany, ' ');
  if (!c1WithSpaces || !c2WithSpaces) return false;

  // Containment: a short window name should still match a longer official one
  // ("Acme" vs "Acme Corp"), bounded so "Acme" does not match "Acmetric".
  //
  // The anchors are lookarounds, not \b: JS defines \b against ASCII \w even
  // under the u flag. Keeping the accent (rather than stripping it to a space,
  // as the [a-z0-9] filter did before) means '\bnestlé\b' can never hold —
  // neither side of the trailing anchor is a word character — so Nestlé
  // Deutschland vs Nestlé would silently stop matching. Same for Ørsted, Zoë
  // and every other name whose first or last letter is non-ASCII.
  //
  // The anchor class is the one normalizeTextKey keeps, deliberately. An anchor
  // class without \p{M} would treat a Devanagari matra as a boundary and split
  // कंपनी mid-word — the key and its boundaries have to agree on what a letter
  // is, or they drift the way #2397 and #2445 fixed elsewhere.
  //
  // Non-Latin containment does not fire here (株式会社メルカリ vs メルカリ): the
  // lookbehind sees 社, a letter, so there is no boundary to assert, and
  // Japanese is not space-delimited so no anchor rule recovers it. Note this
  // pair DID match before this change, but only via the '' === '' collision
  // that erased both names — not through this path. Making it match on purpose
  // needs corporate-form normalisation, tracked separately in #2570.
  //
  // compileLocationKeyword() above reached for lookarounds too, for a related
  // reason ("\b behaves surprisingly at a punctuation edge"); its escape set is
  // reused here because '\-' is an invalid identity escape under u. Both
  // operands are already normalizeTextKey output — letters, marks, digits and
  // spaces only — so the escape is defensive, not load-bearing.
  const bounded = (name: string) => new RegExp(
    `(?<![\\p{L}\\p{M}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{M}\\p{N}])`,
    'u',
  );
  return bounded(c2WithSpaces).test(c1WithSpaces) || bounded(c1WithSpaces).test(c2WithSpaces);
}

export function addDays(dateStr: string, days: number): string {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Reads config/profile.yml's `location.country` (already a documented
// profile field — see config/profile.example.yml) for the country-
// eligibility filter (#2093). Missing file, missing field, or a malformed
// profile all resolve to '' — buildCountryEligibilityFilter treats an empty
// candidate country the same as "not the candidate's own country's US
// no-op" and simply skips the literal-country-name pass-through, which is
// the same conservative "don't penalize missing data" default used
// throughout this file.
export function loadCandidateCountry(profilePath = PROFILE_PATH) {
  if (!existsSync(profilePath)) return '';
  try {
    const raw = (yaml.load(readFileSync(profilePath, 'utf-8')) || {}) as { location?: { country?: unknown } };
    const country = raw?.location?.country;
    return typeof country === 'string' ? country.trim() : '';
  } catch {
    return '';
  }
}

export function loadReApplyWindows(profilePath = PROFILE_PATH): ReApplyWindows {
  if (!existsSync(profilePath)) return {};
  try {
    const raw = (yaml.load(readFileSync(profilePath, 'utf-8')) || {}) as ConfigSection;
    const windows = (raw.re_apply_windows || {}) as Record<string, unknown>;
    const validWindows: ReApplyWindows = {};
    for (const [company, rawWin] of Object.entries(windows)) {
      if (!rawWin || typeof rawWin !== 'object') continue;
      const win = rawWin as Record<string, unknown> & Partial<ReApplyWindow>;
      const lastApplyDate = win.last_apply_date;
      if (typeof lastApplyDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(lastApplyDate)) continue;
      if (isNaN(Date.parse(lastApplyDate))) continue;

      const sameRoleDays = win.same_role_days;
      if (sameRoleDays !== undefined && (!Number.isInteger(sameRoleDays) || sameRoleDays < 0)) continue;

      if (win.applied_to !== undefined && !Array.isArray(win.applied_to)) continue;
      if (win.applied_to !== undefined && (win.applied_to as unknown[]).some(x => typeof x !== 'string')) continue;

      if (win.cross_role_bucket !== undefined && typeof win.cross_role_bucket !== 'string') continue;

      validWindows[company] = win as unknown as ReApplyWindow;
    }
    return validWindows;
  } catch {
    return {};
  }
}

export function buildCooldownFilter(windows: ReApplyWindows | null | undefined, today: string): (job: { company?: string; title?: string }) => { skip: boolean; reason?: string; cooldownUntil?: string } {
  if (!windows || Object.keys(windows).length === 0) {
    return () => ({ skip: false });
  }

  const genericKeywords = new Set(['all', 'roles', 'role', 'family', 'bucket', 'group', 'team']);

  return (job) => {
    const jobCompany = job.company || '';
    const jobTitleLower = (job.title || '').toLowerCase();

    for (const [windowCompany, window] of Object.entries(windows)) {
      if (companyMatch(jobCompany, windowCompany)) {
        const lastApplyDate = window.last_apply_date;
        const sameRoleDays = Number(window.same_role_days || 0);
        if (!lastApplyDate) continue;

        const cooldownUntil = addDays(lastApplyDate, sameRoleDays);
        if (today >= cooldownUntil) {
          continue;
        }

        if (Array.isArray(window.applied_to)) {
          const matchesApplied = window.applied_to.some((role: string) => {
            const roleLower = role.toLowerCase();
            return jobTitleLower.includes(roleLower);
          });
          if (matchesApplied) {
            return { skip: true, reason: `cooldown:${windowCompany}:${cooldownUntil}`, cooldownUntil };
          }
        }

        if (window.cross_role_bucket) {
          const bucketKeywords = window.cross_role_bucket
            .toLowerCase()
            .split('_')
            .filter((kw: string) => kw && !genericKeywords.has(kw));

          const matchesBucket = bucketKeywords.some((kw: string) => {
            if (kw === 'em') {
              return /\bem\b/i.test(jobTitleLower) || jobTitleLower.includes('engineering manager');
            }
            return jobTitleLower.includes(kw);
          });

          if (matchesBucket) {
            return { skip: true, reason: `cooldown:${windowCompany}:${cooldownUntil}`, cooldownUntil };
          }
        }
      }
    }

    return { skip: false };
  };
}


// ── URL rediscovery (--rediscover-404) ──────────────────────────────
// When a tracked company's job URL returns 404/410, the role may have just
// moved to a new URL (Workday/Greenhouse rotate URLs without closing roles).
// These helpers back an opt-in search-and-reverify fallback before giving up.

// extractCareersUrlDomain returns the hostname of a company's careers_url, or
// null when it's missing/unparseable. The presence of a domain is what gates
// the fallback — broad-discovery offers without a careers_url stay ineligible.
export function extractCareersUrlDomain(careersUrl?: string | null): string | null {
  if (!careersUrl) return null;
  try {
    return new URL(careersUrl).hostname;
  } catch {
    return null;
  }
}

// resolveSearchHref unwraps a DuckDuckGo HTML redirect (`/l/?uddg=<encoded>`)
// to its real destination, so domain matching sees the actual host instead of
// duckduckgo.com. Non-redirect hrefs pass through unchanged.
function resolveSearchHref(href: string) {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    const isDdgHost = u.hostname === 'duckduckgo.com' || u.hostname.endsWith('.duckduckgo.com');
    if (isDdgHost && u.pathname === '/l/') {
      const target = u.searchParams.get('uddg');
      if (target) return target;
    }
  } catch {
    /* fall through to the raw href */
  }
  return href;
}

// pickRediscoveredUrl chooses the first result whose hostname *exactly* equals
// the careers domain (no substring/look-alike matches), unwrapping search-engine
// redirects first. Pure + exported so result-matching is unit-testable without
// driving a real browser. Returns null when nothing matches.
export function pickRediscoveredUrl(hrefs: unknown, domain: string): string | null {
  if (!domain || !Array.isArray(hrefs)) return null;
  for (const raw of hrefs) {
    const href = resolveSearchHref(raw);
    let host;
    try {
      host = new URL(href).hostname;
    } catch {
      continue;
    }
    if (host === domain) return href;
  }
  return null;
}

// REDISCOVER_TIMEOUT_MS bounds the single fallback search so a slow or blocked
// search engine can't stall the sequential verify loop.
const REDISCOVER_TIMEOUT_MS = 10_000;

// searchForNewUrl runs one site-scoped search for a moved tracked role and
// returns a same-domain URL if found, else null. Every failure path returns
// null — the fallback must never throw into the verify loop. Leaves the page on
// a blank document so the next checkUrlLiveness call starts clean.
async function searchForNewUrl(page: Page, offer: ScanOffer & { careersUrlDomain?: string }): Promise<string | null> {
  const domain = offer.careersUrlDomain;
  if (!domain) return null;
  const query = `"${offer.title}" "${offer.company}" site:${domain}`;
  try {
    await page.goto(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      { waitUntil: 'domcontentloaded', timeout: REDISCOVER_TIMEOUT_MS },
    );
    const hrefs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a.result__a'))
        .map((a) => a.getAttribute('href'))
        .filter(Boolean),
    );
    return pickRediscoveredUrl(hrefs, domain);
  } catch {
    return null;
  } finally {
    try {
      await page.goto('about:blank');
    } catch {
      /* ignore — best-effort cleanup */
    }
  }
}

// ── Dedup ───────────────────────────────────────────────────────────

const PERMANENT_SCAN_HISTORY_STATUSES = new Set([
  'skipped_invalid_url',
  'skipped_blocked_host',
]);

function daysBetweenIsoDates(start: string, end: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return null;
  const startDate = new Date(`${start}T00:00:00Z`);
  const endDate = new Date(`${end}T00:00:00Z`);
  if (startDate.toISOString().slice(0, 10) !== start || endDate.toISOString().slice(0, 10) !== end) return null;
  return Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
}

export function shouldDedupScanHistoryRow({ firstSeen, status = 'added' }: { firstSeen: string; status?: string }, { recheckAfterDays = null, today = systemToday() }: { recheckAfterDays?: number | null; today?: string } = {}): boolean {
  if (PERMANENT_SCAN_HISTORY_STATUSES.has(status)) return true;
  if (status.startsWith('cooldown:')) {
    const parts = status.split(':');
    const cooldownUntil = parts[parts.length - 1];
    return today < cooldownUntil;
  }
  if (status !== 'added') return true;
  if (recheckAfterDays == null) return true;
  const ageDays = daysBetweenIsoDates(firstSeen, today);
  if (ageDays == null) return true;
  return ageDays < recheckAfterDays;
}

function scanHistoryPolicy(config: { scan_history?: { recheck_after_days?: unknown } } = {}) {
  const raw = config.scan_history?.recheck_after_days;
  const parsed = Number.parseInt(String(raw), 10);
  return {
    recheckAfterDays: Number.isFinite(parsed) && parsed >= 0 ? parsed : null,
  };
}

// The scan-history comparison key lives with the rest of posting identity (src/posting-identity.ts,
// Story #194): what a collector filters on and what gets persisted are two questions, answered in one place.
export const normalizeUrlForDedup = scanHistoryKey;

/**
 * Build the seen-URL set from already-read sources. An absent file is
 * passed as '' (the readIfExists convention shared with
 * `collectSeenCompanyRoles`) — every parse below yields nothing on ''.
 */
export function collectSeenUrls(sources: SeenSources = {}, policy: { recheckAfterDays?: number | null; today?: string } = {}) {
  const { scanHistoryText = '', postings = [], applications = [] } = sources;
  const seen = new Set<string>();
  let recheckEligible = 0;

  // scan-history.tsv
  for (const line of scanHistoryText.split('\n').slice(1)) { // skip header
    const [url, firstSeen, , , , status = 'added'] = line.split('\t');
    if (!url) continue;
    if (shouldDedupScanHistoryRow({ firstSeen, status }, policy)) seen.add(normalizeUrlForDedup(url));
    else recheckEligible++;
  }

  // canonical postings — every source URL the model already holds, in any lifecycle state.
  for (const posting of postings) {
    if (posting.url) seen.add(normalizeUrlForDedup(posting.url));
  }

  // tracked applications — every URL an application is already known by
  for (const application of applications) {
    for (const url of application.urls) seen.add(normalizeUrlForDedup(url));
  }

  return { seen, recheckEligible };
}

/** Every posting of the scan database (any lifecycle state), for the dedup readers. */
async function loadKnownPostings(): Promise<KnownPosting[]> {
  const db = await openDriver(derivePipelineDbPath(PIPELINE_PATH));
  try {
    return await listQueued(db);
  } finally {
    await db.close();
  }
}

/** Every tracked application of the scan database (company, role, known URLs), for the dedup readers. */
async function loadKnownApplications(): Promise<KnownApplication[]> {
  const db = await openDriver(derivePipelineDbPath(PIPELINE_PATH));
  try {
    return await listKnownApplicationsAsync(db);
  } finally {
    await db.close();
  }
}

export async function loadSeenUrls(policy = {}) {
  return collectSeenUrls({
    scanHistoryText: await readScanHistoryTextRuntime(),
    postings: await loadKnownPostings(),
    applications: await loadKnownApplications(),
  }, policy);
}

/**
 * Normalize a company label when no alias map is configured.
 *
 * This deliberately does only the pre-existing behavior: trim and lowercase the
 * raw company name. `buildCompanyCanonicalizer` wraps this with the optional
 * alias map so installs without `company_aliases` keep byte-for-byte dedupe
 * semantics.
 *
 * @param {unknown} name - Raw company value from a tracker row or provider job.
 * @returns {string} Lowercased, trimmed company key.
 */
function defaultCompanyNormalizer(name: string) {
  return String(name ?? '').trim().toLowerCase();
}

/**
 * Build a company-name canonicalizer from `config.company_aliases`.
 *
 * The map is `{ CanonicalName: [alias, ...] }`; every alias and the canonical
 * name itself resolve to the lowercased canonical name. This closes the gap
 * where an ATS org name, for example Greenhouse "Intercom", differs from the
 * tracker/brand label, for example "Fin". Without it, the company+role dedupe
 * key never matches the tracker and the same role is re-scanned every run.
 *
 * Unknown names pass through as plain lowercased text, so behavior is unchanged
 * for companies with no alias entry.
 *
 * Canonical names always keep their own identity when an alias collides with
 * one. An alias claimed by multiple canonical companies also passes through
 * unchanged so malformed config cannot silently merge unrelated companies.
 *
 * @param {Record<string, unknown>|undefined|null} aliases - Optional canonical
 *   company name to alias list map.
 * @returns {(name: unknown) => string} Canonicalizer for tracker and scan-side
 *   company labels.
 */
export function buildCompanyCanonicalizer(aliases: unknown) {
  const map = new Map<string, string>();
  if (aliases && typeof aliases === 'object' && !Array.isArray(aliases)) {
    const entries = Object.entries(aliases);
    const canonicalKeys = new Set();

    // Canonical names always own their identity, independent of YAML key order.
    for (const [canonical] of entries) {
      const canon = defaultCompanyNormalizer(canonical);
      if (!canon) continue;
      map.set(canon, canon);
      canonicalKeys.add(canon);
    }

    const aliasTargets = new Map();
    for (const [canonical, list] of entries) {
      const canon = defaultCompanyNormalizer(canonical);
      if (!canon) continue;
      const arr = Array.isArray(list) ? list : [list];
      for (const a of arr) {
        const alias = defaultCompanyNormalizer(a);
        if (!alias || canonicalKeys.has(alias)) continue;
        if (!aliasTargets.has(alias)) aliasTargets.set(alias, new Set());
        aliasTargets.get(alias).add(canon);
      }
    }

    // Ambiguous aliases fail open as their raw normalized label. This may allow
    // a duplicate through, but it cannot silently suppress another company.
    for (const [alias, targets] of aliasTargets) {
      if (targets.size === 1) map.set(alias, targets.values().next().value);
    }
  }

  /**
   * Canonicalize one raw company label through the alias map.
   *
   * @param {unknown} name - Raw company value from a tracker row or provider job.
   * @returns {string} Canonical lowercased company key.
   */
  return function canonicalizeCompany(name: string) {
    const key = defaultCompanyNormalizer(name);
    return map.get(key) ?? key;
  };
}

const ROLE_LOCATION_SUFFIXES = new Set([
  'amer',
  'americas',
  'amsterdam',
  'apac',
  'austin',
  'barcelona',
  'bay area',
  'belgium',
  'berlin',
  'boston',
  'brussels',
  'budapest',
  'canada',
  'chicago',
  'copenhagen',
  'dublin',
  'emea',
  'eu',
  'europe',
  'finland',
  'france',
  'frankfurt',
  'germany',
  'hamburg',
  'helsinki',
  'india',
  'ireland',
  'italy',
  'la',
  'latin america',
  'lisbon',
  'london',
  'los angeles',
  'madrid',
  'melbourne',
  'milan',
  'montreal',
  'munich',
  'netherlands',
  'new york',
  'north america',
  'nyc',
  'on site',
  'onsite',
  'oslo',
  'paris',
  'poland',
  'porto',
  'prague',
  'remote',
  'rome',
  'san francisco',
  'seattle',
  'sf',
  'singapore',
  'spain',
  'stockholm',
  'sydney',
  'tokyo',
  'toronto',
  'uk',
  'united kingdom',
  'united states',
  'us',
  'usa',
  'vancouver',
  'vienna',
  'warsaw',
  'zurich',
]);

const ROLE_REMOTE_SUFFIXES = new Set([
  'distributed',
  'hybrid',
  'on site',
  'onsite',
  'remote',
  'wfh',
  'work from home',
]);

/**
 * Normalize bracket text before checking whether it is a location suffix.
 *
 * @param {unknown} tag - Text from a trailing parenthetical or bracket suffix.
 * @returns {string} Lowercased, punctuation-normalized suffix text.
 */
function normalizeRoleSuffixTag(tag: string) {
  return String(tag ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Decide whether a trailing role-title suffix is a location/remote tag.
 *
 * Only known remote/location suffixes are stripped. Seniority, discipline, team,
 * and product qualifiers are intentionally preserved so distinct role variants
 * do not collapse to the same scanner dedupe key.
 *
 * @param {unknown} tag - Text from a trailing parenthetical or bracket suffix.
 * @returns {boolean} True when the suffix is safe to remove for dedupe.
 */
function isRoleLocationSuffix(tag: string) {
  const normalized = normalizeRoleSuffixTag(tag);
  if (!normalized) return false;
  if (ROLE_LOCATION_SUFFIXES.has(normalized)) return true;

  const raw = String(tag ?? '').toLowerCase();
  const parts = raw
    .split(/[,/|;]+|\s+(?:and|or)\s+/g)
    .map(normalizeRoleSuffixTag)
    .filter(Boolean);
  if (parts.length > 1 && parts.every(part => ROLE_LOCATION_SUFFIXES.has(part))) return true;

  for (const remote of ROLE_REMOTE_SUFFIXES) {
    const prefix = `${remote} `;
    if (normalized.startsWith(prefix) && ROLE_LOCATION_SUFFIXES.has(normalized.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize a role title for stable scan-time duplicate identity.
 *
 * Equivalent tracker/provider titles should collapse to one key when a company
 * splits a role per location with a trailing tag like "(Berlin)". Requisition
 * IDs live in URLs rather than titles, so this identity remains URL-agnostic.
 *
 * The normalizer lowercases the title, strips trailing location/remote
 * parenthetical/bracketed tags such as "(Berlin)" and "[Remote]", then
 * collapses punctuation and whitespace so em dash vs hyphen or double spaces do
 * not split a key.
 *
 * This helper does not infer posting churn or detect repost clusters. Those
 * post-tracking facts remain the responsibility of detect-reposts.mjs and the
 * company-history `postingChurn` axis.
 *
 * @param {unknown} role - Raw role title from a tracker row or provider job.
 * @returns {string} Normalized role key.
 */
export function normalizeRoleForDedup(role: string) {
  // NFKC up front so full-width brackets fold to their ASCII forms while the
  // suffix loop can still see them: "Engineer （Remote）" now strips the same
  // way "Engineer (Remote)" always did.
  //
  // This does NOT make the loop understand non-Latin suffixes — the tag itself
  // is still matched against the English-only ROLE_LOCATION_SUFFIXES set via
  // normalizeRoleSuffixTag(), which carries its own [a-z0-9] strip. So
  // "エンジニア（東京）" and "エンジニア（大阪）" remain two keys. Teaching the
  // suffix vocabulary other scripts is a separate change (new vocabulary, not
  // a key fix) and is deliberately out of scope here.
  let title = String(role ?? '').normalize('NFKC').toLowerCase();
  while (true) {
    const match = title.match(/\s*[\[(]([^[\]()]+)[\])]\s*$/);
    if (!match || !isRoleLocationSuffix(match[1])) break;
    title = title.slice(0, match.index).trimEnd();
  }
  // Unicode-aware (#2393 family): the [a-z0-9] strip this used to carry keyed
  // every non-Latin title to '', so バックエンドエンジニア and フロントエンド
  // エンジニア at one company shared a dedupe key and the scan dropped the
  // second as already-seen. Space separator keeps the word-collapsing shape.
  return normalizeTextKey(title, ' ');
}

/**
 * Build the canonical company+role dedupe key.
 *
 * This shared helper is used by both the tracker-side load and the scan-side
 * check so those two code paths cannot drift. `canonicalize` defaults to plain
 * lowercase/trim behavior when no alias map is configured.
 *
 * @param {unknown} company - Raw company label.
 * @param {unknown} role - Raw role title.
 * @param {(name: unknown) => string} [canonicalize] - Company canonicalizer.
 * @returns {string} Stable dedupe key in `company::role` form.
 */
export function companyRoleDedupKey(company: string, role: string, canonicalize = defaultCompanyNormalizer) {
  return `${canonicalize(company)}::${normalizeRoleForDedup(role)}`;
}

/**
 * Build the seen-role set from the same three sources as `loadSeenUrls`.
 *
 * Existing rows are canonicalized with the same company aliasing and role-title
 * normalization used for freshly scanned jobs. That lets URL-new duplicates match
 * older entries instead of being evaluated again.
 *
 * Seeding from applications.md alone made the key effectively intra-run: a role
 * added by a prior scan lives in scan-history and pipeline, and does not reach
 * applications.md until the user evaluates and applies. Companies that open one req
 * per city therefore leaked one city variant per scan — run 1 added the SF req
 * (marking the key in memory only), run 2 re-seeded from applications.md, found the
 * key absent, and the NY req cleared both the URL check and the role check.
 *
 * Two deliberate semantics on the scan-history source:
 *
 * - Only `added` rows seed a key. `skipped_expired` / `skipped_invalid_url` /
 *   `skipped_blocked_host` are URL-level failures, not evidence the role was
 *   surfaced; seeding from them would let a dead SF URL bury a live NY req. Because
 *   an expired posting is recorded as `skipped_expired` rather than `added`, this
 *   self-heals: when the canonical posting dies, its city variants become eligible
 *   again on the next scan.
 * - Seeding honours `scan_history.recheck_after_days` via the existing
 *   `shouldDedupScanHistoryRow` predicate, so the role key cannot outlive the URL
 *   key it mirrors.
 *
 * @param {{applications?: KnownApplication[], scanHistoryText?: string, postings?: KnownPosting[]}} sources
 *   Each dedupe source; absent sources default to empty.
 * @param {{recheckAfterDays?: number|null, today?: string}} [policy] - Scan-history
 *   recheck policy, shared with `loadSeenUrls`.
 * @param {(name: unknown) => string} [canonicalize=defaultCompanyNormalizer] -
 *   Company canonicalizer shared with scan-side dedupe.
 * @returns {Set<string>} Existing company+role dedupe keys.
 */
export function collectSeenCompanyRoles(sources: SeenSources = {}, policy = {}, canonicalize = defaultCompanyNormalizer) {
  const { applications = [], scanHistoryText = '', postings = [] } = sources;
  const seen = new Set();
  const add = (company: string, role: string) => {
    const c = String(company ?? '').trim();
    const r = String(role ?? '').trim();
    if (!c || !r) return;
    // Header and markdown-separator cells are not roles.
    if (c.toLowerCase() === 'company') return;
    if (/^[-:]+$/.test(c) || /^[-:]+$/.test(r)) return;
    seen.add(companyRoleDedupKey(c, r, canonicalize));
  };

  // tracked applications — company and role as the database holds them
  for (const application of applications) add(application.company, application.role);

  // scan-history.tsv — url, first_seen, portal, title, company, status, location
  for (const line of scanHistoryText.split('\n').slice(1)) { // skip header
    const [url, firstSeen, , title, company, status = 'added'] = line.split('\t');
    if (!url) continue;
    if (status !== 'added') continue;
    if (!shouldDedupScanHistoryRow({ firstSeen, status }, policy)) continue;
    add(company, title);
  }

  // canonical postings — company and title as the model holds them, in any lifecycle state.
  for (const posting of postings) add(posting.company, posting.title);

  return seen;
}

function readIfExists(filePath: string) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
}

/**
 * Load company+role keys already surfaced by a prior scan or tracked by the user.
 *
 * Thin filesystem wrapper over {@link collectSeenCompanyRoles}, mirroring the
 * source list `loadSeenUrls` already reads.
 *
 * The two leading positional parameters are unchanged, so existing callers keep
 * working. The extra sources are injectable via the trailing options object: the
 * module-level paths are relative to `process.cwd()`, so a test that passes only a
 * sandbox tracker would otherwise pick up the developer's real scan-history and
 * pipeline (CI only avoids this because those files are gitignored).
 *
 * @param {(name: unknown) => string} [canonicalize=defaultCompanyNormalizer] -
 *   Company canonicalizer shared with scan-side dedupe.
 * @param {object} [options] - Additional sources and policy.
 * @param {{recheckAfterDays?: number|null, today?: string}} [options.policy] -
 *   Scan-history recheck policy, shared with `loadSeenUrls`.
 * @param {string} [options.scanHistoryPath=SCAN_HISTORY_PATH] - Scan-history path.
 * @param {KnownPosting[]} [options.postings] - Canonical postings to seed from (default: the scan database).
 * @returns {Set<string>} Existing company+role dedupe keys.
 */
export async function loadSeenCompanyRoles(
  canonicalize = defaultCompanyNormalizer,
  { policy = {}, scanHistoryPath = SCAN_HISTORY_PATH, postings = undefined as KnownPosting[] | undefined, applications = undefined as KnownApplication[] | undefined } = {},
) {
  return collectSeenCompanyRoles({
    applications: applications ?? await loadKnownApplications(),
    scanHistoryText: scanHistoryPath === SCAN_HISTORY_PATH ? await readScanHistoryTextRuntime() : readIfExists(scanHistoryPath),
    postings: postings ?? await loadKnownPostings(),
  }, policy, canonicalize);
}

// ── Pipeline writer ─────────────────────────────────────────────────

function normalizeScanScalar(value: unknown) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function normalizeScanUrl(value: unknown) {
  return String(value ?? '').trim().split(/\s+/)[0] || '';
}

const MARKDOWN_ESCAPE_CHARS: Record<string, string> = {
  '\\': '\\\\',
  '[': '\\[',
  ']': '\\]',
};

function sanitizePipelineUrl(value: unknown) {
  return normalizeScanUrl(value)
    .replace(/[\\[\]]/g, char => MARKDOWN_ESCAPE_CHARS[char])
    .replace(/\|/g, '%7C');
}

export function sanitizeTsvField(value: unknown) {
  const normalized = normalizeScanScalar(value);
  return /^[=+\-@]/.test(normalized) ? `'${normalized}` : normalized;
}

// Trust/legitimacy signal (#1743): the scanner sets offer.trustScore (0-100) +
// offer.trustFlags on every job (see buildTrustValidator). Surface it only when
// it's meaningful — a score below 100 means the validator penalized the posting
// (e.g. missing_apply_url, invalid_url, suspicious_domain). A clean posting
// (score 100) or a scan without trust_filter configured stays byte-identical
// (empty), exactly like the posted:/note: segments.
export function trustIsFlagged(offer: ScanOffer): boolean {
  return typeof offer.trustScore === 'number' && Number.isFinite(offer.trustScore) && offer.trustScore < 100;
}

function trustFlagList(offer: ScanOffer): string[] {
  return Array.isArray(offer.trustFlags)
    ? offer.trustFlags.filter((f: unknown): f is string => typeof f === 'string' && f.trim() !== '')
    : [];
}

// postedAt arrives as epoch ms (or absent). Convert to 'YYYY-MM-DD', or '' when missing.
function postedAtIsoDate(postedAt: unknown) {
  if (typeof postedAt !== 'number' || !Number.isFinite(postedAt) || postedAt <= 0) return '';
  return new Date(postedAt).toISOString().slice(0, 10);
}
export function formatScanHistoryRow(offer: ScanOffer, date: string, status = 'added'): string {
  return [
    normalizeScanUrl(offer.url),
    date,
    offer.source,
    offer.title,
    offer.company,
    status,
    offer.location || '',
    // JD-content fingerprint (#1597): 16 hex chars when the provider's list
    // API shipped a usable description, '' otherwise. Lets later scans flag
    // the same body re-posted under a different company (agency cross-listing)
    // without storing the body. All readers tolerate the extra column.
    offer.fingerprint ?? fingerprintText(offer.description),
    // New trailing column: posting date. Existing readers index by position up to
    // col 7, so appending col 8 is backward-compatible.
    postedAtIsoDate(offer.postedAt),
    // Trust/legitimacy signal (#1743): score (only when the scanner flagged the
    // posting, i.e. < 100) + comma-joined flags. Trailing cols 9-10, so existing
    // index-based readers (fingerprint@7, postedAt@8) are unaffected; a clean
    // posting or a scan without trust_filter leaves both empty.
    trustIsFlagged(offer) ? String(offer.trustScore) : '',
    trustIsFlagged(offer) ? trustFlagList(offer).join(',') : '',
    // Normalized company key (#2093): the canonical company form shared across
    // the tracker (normalizeCompanyName — lowercased, punctuation/whitespace
    // folded, trailing legal-entity suffixes stripped) so "Acme Inc.",
    // "Acme, Inc." and "ACME  Inc" all key to `acme`. Stored at write time so
    // repost/name-matching never has to route through executing a script, and
    // the raw display company in col 5 stays faithful to what the provider
    // returned. Trailing col 12 — purely additive: index-based readers
    // (fingerprint@7, postedAt@8, trust@9-10, and the web parser's first 7
    // cols) are unaffected, and older rows that lack it are tolerated by
    // consumers normalizing the raw name on the fly.
    normalizeCompanyName(offer.company || ''),
  ].map(sanitizeTsvField).join('\t');
}

/**
 * Parse scan-history.tsv rows that carry a fingerprint, for the cross-listing
 * check. Older rows without the 8th column simply never match. Takes the file
 * text ('' for an absent file), like its `collect*` siblings.
 *
 * @param {string} [scanHistoryText] - Full scan-history.tsv contents.
 * @returns {Array<{url: string, dateStr: string, company: string, title: string, fingerprint: string}>}
 */
export function collectFingerprintHistory(scanHistoryText = '') {
  const rows = [];
  for (const line of scanHistoryText.split('\n')) {
    const cols = line.split('\t');
    // Skip the header row. Older 7-col headers fall out of the `cols.length < 8`
    // guard below on their own, but the 12-col header names col 7 `fingerprint`
    // (non-empty), so it would otherwise pass that guard and be read as data.
    // Real rows always carry a URL in col 0, never the literal `url`.
    if (cols[0] === 'url') continue;
    if (cols.length < 8 || !cols[7].trim()) continue;
    rows.push({
      url: (cols[0] || '').trim(),
      dateStr: (cols[1] || '').trim(),
      title: (cols[3] || '').trim(),
      company: (cols[4] || '').trim(),
      fingerprint: cols[7].trim(),
    });
  }
  return rows;
}

/**
 * Wrapper over {@link collectFingerprintHistory}. Reads from PostgreSQL's
 * scan_history table (see lib/scan-history-store.mjs) when called with the
 * default path; an explicit override path (a test fixture file) is still
 * read directly from disk, unchanged.
 *
 * @param {string} [historyPath] - Override for tests.
 */
export async function loadFingerprintHistory(historyPath = SCAN_HISTORY_PATH) {
  const text = historyPath === SCAN_HISTORY_PATH ? await readScanHistoryText() : readIfExists(historyPath);
  return collectFingerprintHistory(text);
}

/**
 * Read the three dedup sources once and derive every per-run dedup structure
 * from that single read (#2382). A scan run used to parse scan-history.tsv
 * three times and pipeline.md/applications.md twice each — at 50k history rows
 * that is ~600 ms of redundant parsing per run.
 *
 * The snapshot is deliberately per-run: callers hold the returned object in
 * run-scoped locals and nothing is cached at module level, so a later run
 * always re-reads the files. Dedup state is therefore frozen at run start;
 * rows appended by a concurrent process mid-run are picked up by the next run
 * (the previous re-read at the cross-listing step could not safely observe
 * them anyway — scan-history appends are not locked).
 *
 * @param {{recheckAfterDays?: number|null, today?: string}} [policy] -
 *   Scan-history recheck policy, shared by the URL and company+role sets.
 * @param {(name: unknown) => string} [canonicalize=defaultCompanyNormalizer] -
 *   Company canonicalizer for the role keys.
 * @returns {{seen: Set<string>, recheckEligible: number, seenCompanyRoles: Set<string>, fingerprintHistory: Array<{url: string, dateStr: string, company: string, title: string, fingerprint: string}>}}
 */
export async function loadDedupSnapshot(policy = {}, canonicalize = defaultCompanyNormalizer) {
  const scanHistoryText = await readScanHistoryTextRuntime();
  const postings = await loadKnownPostings();
  const applications = await loadKnownApplications();
  const { seen, recheckEligible } = collectSeenUrls({ scanHistoryText, postings, applications }, policy);
  const seenCompanyRoles = collectSeenCompanyRoles({ applications, scanHistoryText, postings }, policy, canonicalize);
  const fingerprintHistory = collectFingerprintHistory(scanHistoryText);
  return { seen, recheckEligible, seenCompanyRoles, fingerprintHistory };
}

// Which queue item and link position produced an offer (by its URL as the provider returned it), so Posting
// Enrichment can persist the traceability of ADR-0046. Absent for scans run without the queue and for offers
// whose URL changed after extraction (a rediscovered/migrated one).
const offerRefs = new Map<string, { intakeId: number; linkIndex: number }>();

// Locked (pipeline-lock.mjs) so scan.ts, scan-ats-full.ts and scan-interamt.ts can never interleave their
// writes. Posting Enrichment (Story #194, ADR-0047) decides the identity of each offer — created, merged with a
// posting another origin already recorded, duplicate, or ambiguous — and writes the structured model (ADR-0012
// in Atlas: description and source id from the ATS/API record). A created posting is queued as `pending`
// (`postings.queue_state`, Story #254): there is no separate inbox row.
export async function appendToPipeline(offers: ScanOffer[]): Promise<void> {
  if (offers.length === 0) return;

  await withPipelineLock(PIPELINE_PATH, async () => {
    const db = await openDriver(derivePipelineDbPath(PIPELINE_PATH));
    try {
      for (const offer of offers) {
        // No URL, no identity: nothing to enrich (the scan history still records the offer).
        const url = sanitizePipelineUrl(offer.url) || null;
        if (!url) continue;
        const ref = offerRefs.get(String(offer.url));
        await enrichPosting(db, {
          origin: 'ats',
          intakeId: ref?.intakeId ?? null,
          linkIndex: ref?.linkIndex ?? null,
          url,
          provider: offer.source || 'scan',
          sourceJobId: typeof offer.sourceJobId === 'string' ? offer.sourceJobId : null,
          company: offer.company,
          title: offer.title,
          location: typeof offer.location === 'string' ? offer.location : null,
          description: offer.description || null,
          compensation: offer.salary ?? null,
          postedAt: postedAtIsoDate(offer.postedAt) || null,
          snapshot: {
            contentType: offer.description ? 'text/plain' : 'application/json',
            sourceMethod: 'ats-api',
            payload: offer.description || JSON.stringify(offer),
            captureStatus: 'success',
          },
        });
      }
    } finally {
      await db.close();
    }
  });
}

// scan_history (PostgreSQL) had exactly the same set of concurrent
// writers as data/pipeline.md when it was still data/scan-history.tsv —
// scan.ts, scan-ats-full.ts, scan-interamt.ts and plugins.ts — so it
// keeps taking the same lock appendToPipeline does (keyed on SCAN_HISTORY_PATH
// as an arbitrary, stable lock name — no file at that path is required to
// exist any more). PostgreSQL's own transaction (see appendRows in
// lib/scan-history-store.mjs) prevents row-level corruption on its own, but
// the external lock is kept anyway: tests/scan-history-lock.test.ts already
// proves participation, and holding it avoids a herd of writers all opening
// their own db connection and hitting database contention simultaneously.
export async function appendToScanHistory(offers: ScanOffer[], date: string, status = 'added'): Promise<void> {
  await withPipelineLock(SCAN_HISTORY_PATH, async () => {
    const rows = offers.map((o: ScanOffer) => {
      const values = formatScanHistoryRow(o, date, status).split('\t');
      const row: Record<string, string> = {};
      TSV_COLUMNS_FOR_SCAN_HISTORY.forEach((name: string, i: number) => { row[name] = values[i]; });
      return row;
    });
    const driver = await openDriver(runtimeScanDbTarget());
    try {
      await appendScanHistoryRowsAsync(driver, rows);
    } finally { await driver.close(); }
  });
}

// ── Company blacklist (#1742) ───────────────────────────────────────

const BLACKLIST_PATH = `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}data/blacklist.md`;

/**
 * Parse the user's do-not-apply list (data/blacklist.md, user layer, opt-in).
 *
 * The file is a small markdown table the user owns:
 * `| Company | Since | Scope | Reason |`. Nothing here ever creates or writes
 * it — an absent file means no filtering. Companies are keyed with the same
 * normalization every tracker writer shares (normalizeCompany, #1460), so a
 * blacklist row "Acme Corp." still catches an ATS feed that says "acme corp".
 *
 * @param {string} text - Raw data/blacklist.md content.
 * @returns {Map<string, {company: string, since: string, scope: string, reason: string}>}
 *          Normalized company key → entry. First row wins on duplicate keys.
 */
export function parseBlacklist(text: string) {
  const entries = new Map();
  for (const line of String(text ?? '').replace(/\r/g, '').split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map(s => s.trim());
    const company = cells[1] || '';
    if (!company || /^[-: ]+$/.test(company)) continue; // separator row
    if (company.toLowerCase() === 'company') continue;  // header row
    const key = normalizeCompany(company);
    if (!key || entries.has(key)) continue;
    entries.set(key, {
      company,
      since: cells[2] || '',
      scope: cells[3] || '',
      reason: cells[4] || '',
    });
  }
  return entries;
}

/**
 * Load data/blacklist.md if the user opted in. Absent file = empty Map = no
 * filtering anywhere — the scan stays byte-identical to a pre-#1742 run.
 *
 * @param {string} [filePath] - Override for tests.
 * @returns {Map<string, {company: string, since: string, scope: string, reason: string}>}
 */
export function loadBlacklist(filePath = BLACKLIST_PATH) {
  if (!existsSync(filePath)) return new Map();
  return parseBlacklist(readFileSync(filePath, 'utf-8'));
}

// ── Scan-run + portal-health persistence ────────────────────────────
// Both live in the scan db (scan_runs / source_health_events, src/scan-run-store.ts;
// they replaced data/scan-runs.tsv and data/portal-health.tsv — Taiga SCOPE
// Story #73 / Task #81). The db is the same lane-derived one scan_history uses
// (see scanHistoryDb), so SCOPE_SCAN_HISTORY keeps isolating lanes. Every
// function takes an optional open handle (tests, one-connection callers);
// without one it opens and closes its own short-lived handle.

let runFailureSnapshot: (() => ScanRunSummary) | null = null;

export function registerRunFailureSnapshot(fn: unknown): void {
  runFailureSnapshot = typeof fn === 'function' ? (fn as () => ScanRunSummary) : null;
}

export async function writeRunFailureRow(status = 'failed', db?: DbDriver): Promise<boolean> {
  const snapshot = runFailureSnapshot;
  runFailureSnapshot = null;
  if (!snapshot) return false;
  try {
    const row = { ...snapshot(), status };
    if (db) await appendScanRunAsync(db, row);
    else await withRuntimeScanDb((handle) => appendScanRunAsync(handle, row));
    return true;
  } catch {
    return false;
  }
}

export async function appendScanRunSummary(c: ScanRunSummary, db?: DbDriver): Promise<void> {
  if (db) await appendScanRunAsync(db, c);
  else await withRuntimeScanDb((handle) => appendScanRunAsync(handle, c));
}

async function appendPortalHealthRuntime(records: HealthRecord[]): Promise<void> {
  await withRuntimeScanDb((db) => appendHealthEventsAsync(db, records));
}

async function loadPortalHealthRuntime(): Promise<HealthRecord[]> {
  return withRuntimeScanDb((db) => loadHealthEventsAsync(db));
}

// ── Main ────────────────────────────────────────────────────────────

async function verifyOffers(offers: ScanOffer[], { headedFallback = false, throttleBaseMs = 0, rediscover = false } = {}) {
  // Dynamic imports keep the default zero-token path free of Playwright startup
  let chromium;
  let checkUrlLiveness;
  let checkUrlLivenessWithFallback;
  let createHeadedPageProvider;
  let newLivenessPage;
  let jitteredDelayMs;
  let sleep;
  try {
    ({ chromium } = await import('playwright'));
// @ts-expect-error no .d.ts for this untyped .mjs lib
    ({ checkUrlLiveness, checkUrlLivenessWithFallback, createHeadedPageProvider, newLivenessPage, jitteredDelayMs, sleep } = await import('../liveness/browser.mjs'));
  } catch (err) {
    throw new Error(
      `--verify requires Playwright with Chromium (run "npx playwright install chromium"): ${errorMessage(err)}`,
      { cause: err },
    );
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    throw new Error(
      `--verify could not launch Chromium (run "npx playwright install chromium" or re-run without --verify): ${errorMessage(err)}`,
      { cause: err },
    );
  }

  // Three permanent buckets + one transient passthrough:
  //   verified  → active pages and transient nav errors (retry next scan)
  //   expired   → classifier-confirmed dead postings (HTTP 4xx, redirect markers,
  //               body patterns, listing pages, insufficient content)
  //   dropped   → page loaded but classifier saw no Apply control. --verify is an
  //               opt-in stricter filter; keeping these defeats the purpose.
  //   invalid   → up-front URL guard rejections (malformed / non-http / private)
  const verified = [];
  const expired = [];
  const dropped = [];
  const invalid = [];
  const migrated = [];

  const headed = headedFallback ? createHeadedPageProvider(chromium) : null;
  const getHeadedPage = headed ? () => headed.get() : undefined;

  try {
    const page = await newLivenessPage(browser);
    // Sequential — project rule: never Playwright in parallel
    for (let i = 0; i < offers.length; i++) {
      const offer = offers[i];
      const { result, code, reason } = headed
        ? await checkUrlLivenessWithFallback(page, offer.url, { getHeadedPage })
        : await checkUrlLiveness(page, offer.url);
      if (result === 'expired') {
        // 404/410 on a tracked company may just be a moved role — run one
        // search + re-verify before giving up (opt-in via --rediscover-404).
        // Only http_gone (HTTP 404/410) qualifies; soft-expiry signals
        // (redirect/body/listing) are real closures, not URL moves.
        if (rediscover && code === 'http_gone' && offer.tracked && offer.careersUrlDomain) {
          const newUrl = await searchForNewUrl(page, offer);
          if (newUrl) {
            // Mirror the primary check: without the headed fallback, a
            // challenge-prone domain would flag the rediscovered URL as
            // expired just because the recheck hit the same anti-bot wall.
            const recheck = headed
              ? await checkUrlLivenessWithFallback(page, newUrl, { getHeadedPage })
              : await checkUrlLiveness(page, newUrl);
            // Require a *confirmed* live page before migrating. A transient
            // 'uncertain' (timeout/DNS/5xx) must not commit an unverified URL —
            // fall through to expired (the original 404/410 is a real closure).
            if (recheck.result === 'active') {
              migrated.push({ ...offer, url: newUrl, previousUrl: offer.url });
              console.log(`  🔄 migrated  ${offer.company} | ${offer.title} → ${newUrl}`);
              continue;
            }
          }
        }
        expired.push({ ...offer, reason });
        console.log(`  ❌ expired   ${offer.company} | ${offer.title} (${reason})`);
      } else if (result === 'uncertain' && GUARD_CODES.has(code)) {
        // Guard failures are permanent (not transient like a timeout) — record them
        // separately so they don't end up in pipeline.md but DO appear in scan-history
        // with a precise status, dedup-blocking them on subsequent scans.
        invalid.push({ ...offer, code, reason });
        console.log(`  ⛔ invalid   ${offer.company} | ${offer.title} (${reason})`);
      } else if (result === 'uncertain' && code === 'no_apply_control') {
        // Page loaded but classifier could not find an Apply control. Treat like
        // expired for routing — drop from pipeline AND record in scan-history so
        // we don't burn a verify cycle on the same URL next scan.
        dropped.push({ ...offer, reason });
        console.log(`  ⚠️ no-apply  ${offer.company} | ${offer.title} (${reason})`);
      } else {
        // 'active' or 'uncertain' due to navigation_error (transient — retry next scan)
        verified.push(offer);
        const icon = result === 'active' ? '✅' : '⚠️';
        console.log(`  ${icon} ${result.padEnd(9)} ${offer.company} | ${offer.title}`);
      }

      const wait = i < offers.length - 1 ? jitteredDelayMs(throttleBaseMs) : 0;
      if (wait) await sleep(wait);
    }
  } finally {
    if (headed) await headed.close();
    await browser.close();
  }

  return { verified, expired, dropped, invalid, migrated };
}

// Stable codes from liveness-browser's up-front URL guard. Routing dispatches
// on these codes (not on regex over reason strings) so wording can change
// without breaking the pipeline.
const GUARD_CODES = new Set(['invalid_url', 'unsupported_protocol', 'blocked_host']);

// guardStatusFor maps a guard code to the canonical scan-history status string.
function guardStatusFor(code: string) {
  if (code === 'blocked_host') return 'skipped_blocked_host';
  // invalid_url and unsupported_protocol both surface as malformed input
  return 'skipped_invalid_url';
}

// ── CLI args ────────────────────────────────────────────────────────
// #2270: `node src/scan/legacy-scan.ts --help` used to run a full live scan and write to
// pipeline.md/scan-history.tsv instead of printing usage — the flag was
// never checked at all. Same shape as scan-ats-full.ts (#1633/#1635),
// reply-watch.mjs (#2743/#2745) and dedup-tracker.mjs (#2744/#2746), shared
// via lib/cli-flags.mjs's validateFlags() (#2775).
const KNOWN_FLAGS = [
  '--dry-run', '--verify', '--headed-fallback', '--throttle', '--rediscover-404',
  '--include-blacklisted', '--company', '--posted-after', '--posted-before',
  '--since', '--quiet', '--help', '-h',
];

// Flags whose space-separated value is the NEXT argv token (the `--flag=value`
// form is self-contained and never needs this). --throttle is deliberately
// excluded: only its bare and `--throttle=<ms>` forms are read below, so a
// following token is never its value.
const VALUE_FLAGS = ['--company', '--posted-after', '--posted-before', '--since'];

const USAGE = `Usage:
  node src/scan/legacy-scan.ts                              # scan all enabled companies
  node src/scan/legacy-scan.ts --dry-run                    # preview without writing files
  node src/scan/legacy-scan.ts --company Cohere             # scan a single company
  node src/scan/legacy-scan.ts --verify                     # Playwright-check each new URL; drop expired postings
  node src/scan/legacy-scan.ts --verify --headed-fallback   # retry anti-bot-blocked URLs in a headed browser (needs a display)
  node src/scan/legacy-scan.ts --verify --throttle          # jittered ~5-10s gap between checks (stay under rate limits)
  node src/scan/legacy-scan.ts --verify --throttle=8000     # custom base gap in ms (waits base..2*base)
  node src/scan/legacy-scan.ts --rediscover-404             # re-verify tracked URLs that 404/410 (rides on --verify)
  node src/scan/legacy-scan.ts --include-blacklisted        # let data/blacklist.md matches through (annotated)
  node src/scan/legacy-scan.ts --since 7                    # postings from the last 7 days
  node src/scan/legacy-scan.ts --posted-after 2026-07-01    # absolute lower bound on posting date
  node src/scan/legacy-scan.ts --posted-before 2026-08-01   # absolute upper bound on posting date
  node src/scan/legacy-scan.ts --help                       # print this usage block and exit`;

async function main() {
  const args = process.argv.slice(2);
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS });
  const dryRun = args.includes('--dry-run');
  if (!dryRun) admitOrExit('scan');
  const verify = args.includes('--verify');
  // Opt-in: on an anti-bot challenge (e.g. pracuj.pl Cloudflare wall), retry the
  // URL in a headed browser. Off by default — headed Chromium needs a display, so
  // scheduled/unattended scans should not rely on it.
  const headedFallback = args.includes('--headed-fallback');
  // --throttle or --throttle=<ms>: jittered gap between --verify checks to stay
  // under rate-based WAF limits (pracuj.pl flags the session after a few rapid
  // hits). Default base 5000ms. Off by default — most ATS feeds don't need it.
  const throttleArg = args.find((a) => a === '--throttle' || a.startsWith('--throttle='));
  const throttleBaseMs = throttleArg ? (Number(throttleArg.split('=')[1]) || 5000) : 0;
  // --rediscover-404: when a tracked company's URL 404/410s, search for the
  // moved role and re-verify before marking it expired. Opt-in; rides on --verify.
  const rediscover = args.includes('--rediscover-404');
  // --include-blacklisted: bypass the data/blacklist.md filter for auditing.
  // Matching postings flow through annotated instead of being counted out.
  const includeBlacklisted = args.includes('--include-blacklisted');
  // flagValue reads both `--flag value` and `--flag=value`; a bare indexOf misses
  // the second form entirely and silently falls back to the unfiltered default.
  //
  // flagValue alone cannot tell an ABSENT flag from one passed with no operand —
  // both give undefined — so it is paired with hasFlag, per cli-flags.mjs's own
  // guidance. Without that, a trailing `--posted-after` would fall back to "no
  // bound" and scan everything: the same silent-default failure this fixes.
  const requireValue = (flag: string) => {
    const value = flagValue(args, flag);
    if (value === undefined || value === '') {
      if (hasFlag(args, flag)) {
        console.error(`Error: ${flag} requires a value`);
        process.exit(1);
      }
      return null;
    }
    return value;
  };
  const filterCompany = requireValue('--company')?.toLowerCase() ?? null;
  // --posted-after / --posted-before <YYYY-MM-DD>: absolute-date bounds on the
  // employer's real posting date (job.postedAt), gated against a typo since a
  // silently-ignored bound would look like "no jobs matched" instead of an error.
  const isValidIsoDate = (s: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  };
  const postedAfter = requireValue('--posted-after');
  const postedBefore = requireValue('--posted-before');
  if (postedAfter != null && !isValidIsoDate(postedAfter)) {
    console.error(`Error: --posted-after expects YYYY-MM-DD, got "${postedAfter}"`);
    process.exit(1);
  }
  if (postedBefore != null && !isValidIsoDate(postedBefore)) {
    console.error(`Error: --posted-before expects YYYY-MM-DD, got "${postedBefore}"`);
    process.exit(1);
  }

  // --since <days>: a RELATIVE lower bound on the employer's posting date —
  // the same thing --posted-after expresses absolutely, and it filters exactly
  // like it does. Matches scan-ats-full.ts, which has always treated --since
  // as a filter; one flag name should not mean two different things.
  //
  // It additionally unlocks an optimisation. providers/workday.mjs returns
  // postings newest-first and can stop paginating once a page is entirely past
  // the window, but that only fires when ctx carries sinceMs — and scan.ts
  // built a bare makeHttpCtx(), so every Workday tenant paginated to its
  // max_pages cap on every run however stale the deep pages were.
  //
  // Flag presence, operand validity, duplicate occurrences and the
  // out-of-Date-range case are all handled by the SHARED parseSinceDays(), so
  // scan-ats-full.ts cannot disagree about what --since means (#2498).
  const since = parseSinceDays(args);
  if (since.error) {
    console.error(`Error: ${since.error}`);
    process.exit(1);
  }
  const sinceDays = since.days;

  const effectiveAfter = resolveEffectiveAfter(postedAfter, sinceDays);

  // 1. Load providers
  const providers = await loadProviders(PROVIDERS_DIR);
  if (providers.size === 0) {
    console.error('Error: no providers loaded from providers/');
    process.exit(1);
  }

  // 2. Read portals.yml
  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found. Run onboarding first.');
    process.exit(1);
  }

  let rawConfig: unknown;
  try {
    rawConfig = parseYaml(readFileSync(PORTALS_PATH, 'utf-8'));
  } catch (err) {
    console.error(`Error: failed to parse ${PORTALS_PATH}: ${errorMessage(err)}`);
    process.exit(1);
  }
  const config: PortalsConfig = rawConfig && typeof rawConfig === 'object' ? (rawConfig as PortalsConfig) : {};
  const companies: PortalEntry[] = Array.isArray(config.tracked_companies) ? config.tracked_companies : [];
  const boards: PortalEntry[] = Array.isArray(config.job_boards) ? config.job_boards : [];

  // Merge in dynamically-discovered sources from the DB registry (sources
  // table, migration v11) — companies/boards discovered via Gmail intake or
  // backfill, on top of portals.yml's manually curated list. A source with a
  // known provider gets an explicit `provider:` (skips detect()); one with
  // no detected provider (custom careers, provider 'unknown') is skipped —
  // it stays registered for future re-detection, just not scanned yet.
  {
    const registryDb = await openDriver(derivePipelineDbPath(PIPELINE_PATH));
    try {
      const { listCareerSitesAsync, listEnabledSourcesAsync } = await import('../../lib/source-registry.ts');
      // enabled sources first: a company that has a real job system is never read as a web page
      const dbSources = [...await listEnabledSourcesAsync(registryDb), ...await listCareerSitesAsync(registryDb)];
      mergeRegistrySources(companies, dbSources);
    } finally {
      await registryDb.close();
    }
  }
  const titleFilter = buildTitleFilter(config.title_filter);

  // Seniority tier classifier integration
  let classifyTier: ((title: string) => string) | null = null;
  const skipTiers = Array.isArray(config.skip_tiers)
    ? config.skip_tiers.filter((t: unknown): t is string => typeof t === 'string').map((t: string) => t.toLowerCase())
    : [];
  if (skipTiers.length > 0) {
// @ts-expect-error no .d.ts for this untyped .mjs lib
    const mod = await import('./classify-tier.mjs');
    classifyTier = mod.classifyTier || mod.default;
  }

  const locationFilter = buildLocationFilter(config.location_filter);
  const postingAgeFilter = buildPostingAgeFilter(config.max_posting_age_days);
  const postedDateFilter = buildPostedDateFilter(effectiveAfter, postedBefore);

  // Same bound the filter above uses, widened by max_posting_age_days when set.
  // Derived by the same helper so the hint and the filter cannot disagree.
  const earlyStopSinceMs = resolveEarlyStopMs(effectiveAfter, config.max_posting_age_days);
  const salaryFilter = buildSalaryFilter(config.salary_filter);
  const trustValidator = buildTrustValidator(config.trust_filter);
  const contentFilter = buildContentFilter(config.content_filter);
  const candidateCountry = loadCandidateCountry();
  const countryEligibilityFilter = buildCountryEligibilityFilter(config.country_eligibility_filter, candidateCountry);
  const visaFilter = buildVisaFilter(config.visa_filter);
  const visaEnabled = Boolean(config.visa_filter) && config.visa_filter?.enabled !== false;

  // 3. Resolve a provider for each enabled company / board
  const targets: ScanTarget[] = [];
  let skippedCount = 0;
  let boardCount = 0;
  const resolveErrors: ScanError[] = [];
  const agentHandoff: { company: string; method: string; query: unknown }[] = [];

  /**
   * Processes a list of configuration entries, resolves their appropriate data providers,
   * and appends valid entries to the global scanning targets list.
   * @param {Array<{ name?: string, enabled?: boolean, [key: string]: unknown }>} entries - List of entries.
   * @param {{ isBoard?: boolean }} [options={}] - Configuration options.
   */
  function resolveEntries(entries: PortalEntry[], { isBoard = false }: { isBoard?: boolean } = {}) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.enabled === false) continue;
      if (typeof entry.name !== 'string' || !entry.name.trim()) {
        console.error(`⚠️  Skipping entry — missing or non-string 'name' field: ${JSON.stringify(entry)}`);
        continue;
      }
      if (filterCompany && !entry.name.toLowerCase().includes(filterCompany)) continue;

      const resolved = resolveProvider(entry, providers);
      if (!resolved) {
        skippedCount++;
        if (entry.scan_method === 'websearch') {
          agentHandoff.push({
            company: entry.name,
            method: 'websearch',
            query: entry.scan_query || entry.search_query || entry.careers_url || '',
          });
        }
        continue;
      }

      if (resolved.error) {
        resolveErrors.push({ company: entry.name, error: resolved.error });
        continue;
      }

      targets.push({ ...entry, name: entry.name, _provider: resolved.provider, _isBoard: isBoard });
      if (isBoard) boardCount++;
    }
  }

  resolveEntries(companies);
  resolveEntries(boards, { isBoard: true });

  const localParserCount = targets.filter(t => t._provider.id === 'local-parser').length;
  const companyCount = targets.length - boardCount;
  const parts = [`${companyCount} companies`];
  if (boardCount > 0) parts.push(`${boardCount} job boards`);
  parts.push(`${localParserCount} local parser`);
  parts.push(`${skippedCount} skipped — no provider matched`);
  console.log(`Scanning ${parts.join('; ')} via providers`);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // 3.5. Load the user's do-not-apply list (#1742). Opt-in: absent file =
  // empty Map = the filter below never fires.
  const blacklist = loadBlacklist();

  // 4. Load dedup sets — one read per source file for the whole run (#2382).
  const historyPolicy = scanHistoryPolicy(config);
  const canonicalizeCompany = buildCompanyCanonicalizer(config.company_aliases);
  const dedupSnapshot = await loadDedupSnapshot(historyPolicy, canonicalizeCompany);
  const seenUrls = dedupSnapshot.seen;
  const seenCompanyRoles = dedupSnapshot.seenCompanyRoles;

  // 5. Fetch from each target
  const date = systemToday();
  const windows = loadReApplyWindows();
  const cooldownFilter = buildCooldownFilter(windows, date);
  let totalFilteredCooldown = 0;
  const cooldownOffers: { job: ScanOffer; status: string }[] = [];
  let totalFound = 0;
  let totalFilteredTitle = 0;
  let totalFilteredTier = 0;
  let totalFilteredLocation = 0;
  let totalFilteredPostingAge = 0;
  let totalFilteredPostedDate = 0;
  let totalFilteredSalary = 0;
  let totalFilteredContent = 0;
  let totalFilteredCountryEligibility = 0;
  let totalFilteredBlacklist = 0;
  let annotatedBlacklisted = 0;
  let totalFilteredVisa = 0;
  let totalDupes = 0;
  const newOffers: ScanOffer[] = [];
  const errors: ScanError[] = [...resolveErrors];
  const emptyTargets: string[] = [];
  const extractionResults = new Map<number, ExtractionOutput | { error: string }>();

  // Arm the failure-path row (#2643) now that the sweep is about to start and
  // every counter it reads is in scope. new_added is hardcoded 0 on a failed
  // run even if the sweep added postings before dying (the count isn't settled
  // mid-sweep). Excluded from trend averages so it can't skew them, but a
  // raw-TSV reader should treat that 0 as a sentinel, not a true count.
  if (!dryRun) {
    registerRunFailureSnapshot(() => ({
      timestamp: new Date().toISOString(),
      companies: targets.filter(t => !t._isBoard).length,
      boards: targets.filter(t => t._isBoard).length,
      found: totalFound, filteredTitle: totalFilteredTitle, filteredTier: totalFilteredTier,
      filteredLocation: totalFilteredLocation, filteredPostingAge: totalFilteredPostingAge,
      filteredSalary: totalFilteredSalary, filteredContent: totalFilteredContent,
      filteredCooldown: totalFilteredCooldown, dupes: totalDupes, newAdded: 0,
      errors: errors.length, filteredBlacklist: totalFilteredBlacklist,
      filteredVisa: totalFilteredVisa, filteredPostedDate: totalFilteredPostedDate,
      filteredCountryEligibility: totalFilteredCountryEligibility,
    }));
    // Ctrl-C mid-sweep is the common abort. Best effort: record, then die
    // with the conventional SIGINT code.
    process.once('SIGINT', () => {
      void writeRunFailureRow('failed').finally(() => process.exit(130));
    });
  }

  // ATS Source Scan is a collector (ADR-0043 arrow A2): every fetched source is handed to the
  // Unified Intake Queue as one envelope, and the legacy filter chain below then runs as the
  // queue's consumer in this same job (temporary composition, cut by Story #193). A --dry-run
  // never touches the queue: the same envelopes are extracted from memory.
  const runId = `${Date.now()}-${process.pid}`;
  const queueDb = dryRun ? null : await openDriver(derivePipelineDbPath(PIPELINE_PATH));
  const previewEnvelopes: NewIntakeItem[] = [];
  class HandoffError extends Error {}
  async function handOff(envelope: AtsEnvelopePayload<ScanOffer>, targetIndex: number) {
    try {
      const item = buildAtsQueueItem(envelope, targetIndex);
      if (queueDb) await enqueueIntakeItem(queueDb, item);
      // The serialized envelope is what the extraction reads in both modes, so a dry-run sees what the queue would hold.
      else previewEnvelopes.push(item);
    } catch (err) {
      throw new HandoffError(`intake queue hand-off failed for ${envelope.target.name}: ${errorMessage(err)}`, { cause: err });
    }
  }

  /** The filter chain, unchanged: one fetched job in, at most one new offer out (counters and dedup sets are run-wide). */
  function processJob(job: ScanOffer, company: { name: string; careers_url?: unknown }, sourceName: string) {
    // Trust enrichment — runs before filters, never drops
    const trustResult = trustValidator(job);
    job.trustScore = trustResult.score;
    job.trustFlags = trustResult.flags;
    job.trustLevel = trustResult.level;

    // Company blacklist (#1742) — the user's own do-not-apply decision,
    // checked first: it's company-level, not a per-posting signal. Never
    // silent: skips are counted and reported in the run summary, and
    // --include-blacklisted lets the posting through annotated instead.
    if (blacklist.size > 0) {
      const blEntry = blacklist.get(normalizeCompany(job.company || company.name || ''));
      if (blEntry) {
        if (!includeBlacklisted) {
          totalFilteredBlacklist++;
        return;
        }
        annotatedBlacklisted++;
        job.blacklisted = true;
        const label = `blacklisted${blEntry.reason ? `: ${blEntry.reason}` : ''}`;
        job.note = typeof job.note === 'string' && job.note.trim()
          ? `${label} — ${job.note}`
          : label;
      }
    }

    if (!titleFilter(job.title)) {
      totalFilteredTitle++;
      return;
    }
    if (classifyTier && skipTiers.includes(classifyTier(job.title))) {
      totalFilteredTier++;
      return;
    }
    // job.title is passed so a role whose remoteness is stated in the title
    // ("Program Manager - Remote") isn't rejected for a city-only location.
    if (!locationFilter(job.location, job.url, job.title)) {
      totalFilteredLocation++;
      return;
    }
    if (!postingAgeFilter(job.postedAt)) {
      totalFilteredPostingAge++;
      return;
    }
    if (!postedDateFilter(job.postedAt)) {
      totalFilteredPostedDate++;
      return;
    }
    if (!salaryFilter(job.salary)) {
      totalFilteredSalary++;
      return;
    }
    if (!contentFilter(job.description, matchedTitleKeywords(job.title, config.title_filter))) {
      totalFilteredContent++;
      return;
    }
    if (!countryEligibilityFilter(job.description)) {
      totalFilteredCountryEligibility++;
      return;
    }
    if (!visaFilter(job.description)) {
      totalFilteredVisa++;
      return;
    }
    const dedupUrl = normalizeUrlForDedup(job.url);
    if (seenUrls.has(dedupUrl)) {
      totalDupes++;
      return;
    }
    const key = companyRoleDedupKey(job.company, job.title, canonicalizeCompany);
    if (seenCompanyRoles.has(key)) {
      totalDupes++;
      return;
    }
    const cooldownResult = cooldownFilter(job);
    if (cooldownResult.skip) {
      totalFilteredCooldown++;
      cooldownOffers.push({
        job: { ...job, source: sourceName },
        status: cooldownResult.reason ?? '',
      });
      return;
    }
    // Mark as seen to avoid intra-scan dupes
    seenUrls.add(dedupUrl);
    seenCompanyRoles.add(key);
    // Tag with the company's careers domain so verify can offer a 404/410
    // rediscovery fallback. A null domain (no careers_url) marks the offer
    // as broad-discovery — ineligible for the fallback, per the issue scope.
    const careersUrlDomain = extractCareersUrlDomain(company.careers_url as string | undefined);
    newOffers.push({
      ...job,
      source: sourceName,
      tracked: Boolean(careersUrlDomain),
      careersUrlDomain,
    });
  }

  const tasks = targets.map(company => ({ providerId: company._provider.id, run: async () => {
    let provider = company._provider;
    // includeUndated is deliberately ALWAYS true, independent of the window.
    // It does not mean "include undated postings in the results" — scan.ts
    // already decides that downstream, where buildPostedDateFilter passes a
    // posting with no parseable date. It means "provider, do not pre-empt that
    // decision": without it, workday.mjs's no-date-skip returns page 0 only for
    // any tenant whose CXS payload omits postedOn entirely, silently dropping
    // postings this scanner would have kept.
    //
    // It covers the all-undated tenant, not the mixed one. workday.mjs's
    // pageIsPastWindow reads dated postings only, so on a page mixing stale
    // dated postings with undated ones the early-stop still fires and undated
    // postings on later pages go unfetched. Documented in modes/scan.md; the
    // fix belongs in workday.mjs, where closing it costs the optimisation on
    // every tenant that mixes.
    const ctx = { ...makeHttpCtx(), sinceMs: earlyStopSinceMs, includeUndated: true };
    let sourceName = provider.id === 'local-parser' ? 'local-parser' : `${provider.id}-api`;
    try {
      let jobs: ScanOffer[];
      // set by the career-page reader when it found no opening
      const unread: { page?: PageContent } = {};
      try {
        jobs = await provider.fetch(company, { ...ctx, onUnread: (page: PageContent) => { unread.page = page; } }) as ScanOffer[];
      } catch (parserErr) {
        if (provider.id !== 'local-parser') throw parserErr;
        const fallback = resolveProvider(company, providers, { skipIds: ['local-parser'] });
        if (!fallback || fallback.error) throw parserErr;
        provider = fallback.provider;
        sourceName = `${provider.id}-api`;
        jobs = await provider.fetch(company, ctx) as ScanOffer[];
        errors.push({
          company: company.name,
          error: `local parser failed, used API fallback: ${errorMessage(parserErr)}`,
        });
      }
      if (!Array.isArray(jobs)) {
        throw new Error(`${provider.id}: fetch() did not return an array`);
      }
      totalFound += jobs.length;
      if (!company._isBoard && jobs.length === 0) {
        emptyTargets.push(company.name);
      }
      if (unread.page && queueDb && typeof company._sourceRegistryId === 'number') {
        await askAiToReadCareerSite(queueDb, { sourceId: company._sourceRegistryId, company: company.name, url: String(company.api), page: unread.page });
      }
      if (jobs.length > 0) {
        await handOff({
          runId,
          sourceName,
          providerId: provider.id,
          target: {
            name: company.name,
            isBoard: company._isBoard,
            careersUrl: typeof company.careers_url === 'string' ? company.careers_url : null,
            sourceRegistryId: typeof company._sourceRegistryId === 'number' ? company._sourceRegistryId : null,
          },
          fetchedAt: new Date().toISOString(),
          jobs,
        }, targets.indexOf(company));
      }
    } catch (err) {
      // A failing queue is not a failing source: it ends the run (nothing is half-recorded as a fetch error).
      if (err instanceof HandoffError) throw err;
      errors.push({
        company: company.name,
        error: errorMessage(err),
        kind: classifyFetchError(err),
      });
    }
  } }));

  let drain: Awaited<ReturnType<typeof claimAtsItems>> | null = null;
  const registry = new AdapterRegistry().register(createAtsEnvelopeAdapter<ScanOffer>());
  try {
    await fetchInLanes(tasks, CONCURRENCY);

    // Opportunity Extraction (Story #193): the adapter registry turns each ats envelope into its
    // opportunities (the provider's jobs, in order) and the legacy filter chain runs over them.
    // An envelope whose extraction throws is reported against its company, as a throwing filter always was.
    const extract = async (input: ExtractionInput & { intakeId?: number }): Promise<ExtractionOutput | { error: string }> => {
      let company = input.originRef.split('/').slice(2).join('/');
      try {
        const output: ExtractionOutput<AtsJobDetail<ScanOffer>, { sourceName: string; target: AtsEnvelopePayload['target'] }> = await registry.extract(input);
        const target = output.context!.target;
        company = target.name;
        for (const opp of output.opportunities) {
          if (input.intakeId !== undefined) offerRefs.set(String(opp.detail.job.url), { intakeId: input.intakeId, linkIndex: opp.linkIndex });
          processJob(opp.detail.job, { name: target.name, careers_url: target.careersUrl }, output.context!.sourceName);
        }
        return output;
      } catch (err) {
        errors.push({ company, error: errorMessage(err), kind: classifyFetchError(err) });
        return { error: errorMessage(err) };
      }
    };
    if (queueDb) {
      // Only this run's own envelopes are claimed; those of a crashed run are closed, not reinterpreted (Issue #242).
      drain = await claimAtsItems(queueDb, runId);
      for (const item of drain.items) extractionResults.set(item.intakeId, await extract(item));
    } else {
      for (const item of previewEnvelopes) await extract(item);
    }
  } catch (err) {
    await queueDb?.close();
    throw err;
  }

  // Record scan outcome for any target that came from the DB source registry
  // (sources table) — company-level health, distinct from individual posting
  // liveness. Skips targets from portals.yml (no _sourceRegistryId).
  {
    const registryTargets = targets.filter(t => t._sourceRegistryId);
    if (registryTargets.length > 0) {
      const erroredNames = new Set(errors.map(e => e.company));
      const registryDb = await openDriver(derivePipelineDbPath(PIPELINE_PATH));
      try {
        const { recordScanResultAsync } = await import('../../lib/source-registry.ts');
        for (const t of registryTargets) {
          const errored = erroredNames.has(t.name);
          await recordScanResultAsync(registryDb, t._sourceRegistryId!, {
            status: errored ? 'error' : 'ok',
            error: errored ? (errors.find(e => e.company === t.name)?.error ?? null) : null,
          });
        }
      } finally {
        await registryDb.close();
      }
    }
  }

  // 5.5. Optional liveness verification — drop expired and guard-rejected postings
  let verifiedOffers = newOffers;
  let expiredOffers: ScanOffer[] = [];
  let droppedOffers: ScanOffer[] = [];
  let invalidOffers: ScanOffer[] = [];
  let migratedOffers: ScanOffer[] = [];
  if (verify && newOffers.length > 0) {
    console.log(`\nVerifying liveness of ${newOffers.length} new offer(s) with Playwright (sequential)...`);
    const result = await verifyOffers(newOffers, { headedFallback, throttleBaseMs, rediscover });
    verifiedOffers = result.verified;
    expiredOffers = result.expired;
    droppedOffers = result.dropped;
    invalidOffers = result.invalid;
    migratedOffers = result.migrated;
    // Migrated offers re-enter the pipeline at their newly discovered URL.
    if (migratedOffers.length > 0) {
      verifiedOffers = [...verifiedOffers, ...migratedOffers];
    }
  }

  // 5.7. Cross-listing check (#1597): fingerprint each new offer's JD body and
  // compare against recent history rows from a DIFFERENT company — the same
  // requirements text under two names is usually an agency re-post of a direct
  // listing (or vice versa), which URL and company+role dedup both miss.
  // Fingerprints are computed once here and reused by appendToScanHistory.
  for (const offer of verifiedOffers) {
    offer.fingerprint = fingerprintText(offer.description);
  }
  // History rows come from the run-start snapshot: nothing has appended to
  // scan-history.tsv yet at this point in the run (all writes happen below),
  // so this sees the same bytes a re-read would — minus the third full parse.
  const crossListings = findCrossListings(verifiedOffers, dedupSnapshot.fingerprintHistory);

  // 6. Write results
  if (!dryRun && verifiedOffers.length > 0) {
    await appendToPipeline(verifiedOffers);
    await appendToScanHistory(verifiedOffers, date);
  }
  if (!dryRun && cooldownOffers.length > 0) {
    const cooldownGroups: Record<string, ScanOffer[]> = {};
    for (const item of cooldownOffers) {
      if (!cooldownGroups[item.status]) {
        cooldownGroups[item.status] = [];
      }
      cooldownGroups[item.status].push(item.job);
    }
    for (const [status, group] of Object.entries(cooldownGroups)) {
      await appendToScanHistory(group, date, status);
    }
  }
  // Expired postings — plus the old URLs of migrated offers — are recorded as
  // skipped_expired so subsequent scans dedup-skip the dead URLs.
  const expiredForHistory = [
    ...expiredOffers,
    ...migratedOffers.map(o => ({ ...o, url: o.previousUrl as string })),
  ];
  if (!dryRun && expiredForHistory.length > 0) {
    await appendToScanHistory(expiredForHistory, date, 'skipped_expired');
  }
  // Pages that loaded but had no Apply control: record so we don't re-verify
  // them next scan, but never let them reach pipeline.md.
  if (!dryRun && droppedOffers.length > 0) {
    await appendToScanHistory(droppedOffers, date, 'skipped_no_apply_control');
  }
  // Guard-rejected URLs (invalid / unsupported protocol / blocked host) are
  // recorded with a precise status so subsequent scans dedup-skip them via
  // loadSeenUrls, but they never reach pipeline.md.
  if (!dryRun && invalidOffers.length > 0) {
    // Group by code so the TSV reflects the actual reason category.
    const byStatus = new Map<string, ScanOffer[]>();
    for (const o of invalidOffers) {
      const status = guardStatusFor(String(o.code));
      if (!byStatus.has(status)) byStatus.set(status, []);
      byStatus.get(status)!.push(o);
    }
    for (const [status, group] of byStatus) {
      await appendToScanHistory(group, date, status);
    }
  }

  // The opportunities are persisted: only now are the queue items done (a crash before this
  // point leaves them to the lease, and the next run re-extracts them idempotently).
  if (queueDb && drain) {
    const completions: AtsCompletion[] = drain.items.map((item) => {
      const r = extractionResults.get(item.intakeId)!;
      return 'adapterId' in r ? { intakeId: item.intakeId, output: r } : { intakeId: item.intakeId, error: r.error };
    });
    try {
      await completeAtsItems(queueDb, drain.owner, completions);
      const retention = await applyIntakePayloadRetention(queueDb);
      if (retention.anomaly) console.warn(`[scan] intake_payload_retention_days was missing or invalid and was restored from its seed`);
      if (retention.cleared > 0) console.log(`Intake payloads cleared by retention (${retention.retentionDays}d): ${retention.cleared}`);
    } finally {
      await queueDb.close();
    }
  }

  // 7. Print summary
  console.log(`\n${'━'.repeat(45)}`);
  console.log(`Portal Scan — ${date}`);
  console.log(`${'━'.repeat(45)}`);
  const summaryCompanies = targets.filter(t => !t._isBoard).length;
  const summaryBoards = targets.filter(t => t._isBoard).length;
  console.log(`Companies scanned:     ${summaryCompanies}`);
  if (summaryBoards > 0) console.log(`Job boards scanned:    ${summaryBoards}`);
  console.log(`Total jobs found:      ${totalFound}`);
  if (config.title_filter || totalFilteredTitle > 0) {
    console.log(`Filtered by title:     ${totalFilteredTitle} removed`);
  }
  if (skipTiers.length > 0) {
    console.log(`Filtered by tier:      ${totalFilteredTier} removed`);
  }
  if (config.location_filter || totalFilteredLocation > 0) {
    console.log(`Filtered by location:  ${totalFilteredLocation} removed`);
  }
  if (config.max_posting_age_days != null || totalFilteredPostingAge > 0) {
    console.log(`Filtered by age:       ${totalFilteredPostingAge} removed`);
  }
  // effectiveAfter, not postedAfter — --since sets a lower bound too, and a
  // scan that filtered by date should say so regardless of which flag set it.
  if (effectiveAfter || postedBefore) {
    console.log(`Filtered by posted date: ${totalFilteredPostedDate} removed`);
  }
  if (config.salary_filter || totalFilteredSalary > 0) {
    console.log(`Filtered by salary:    ${totalFilteredSalary} removed`);
  }
  if (config.content_filter || totalFilteredContent > 0) {
    console.log(`Filtered by content:   ${totalFilteredContent} removed`);
  }
  if (config.country_eligibility_filter || totalFilteredCountryEligibility > 0) {
    console.log(`Filtered by country eligibility: ${totalFilteredCountryEligibility} removed`);
  }
  if (visaEnabled) {
    console.log(`Filtered by visa:      ${totalFilteredVisa} removed`);
  }
  if (Object.keys(windows).length > 0 || totalFilteredCooldown > 0) {
    console.log(`Filtered by cooldown:  ${totalFilteredCooldown} removed`);
  }
  console.log(`Duplicates:            ${totalDupes} skipped`);
  if (blacklist.size > 0) {
    if (includeBlacklisted) {
      console.log(`Blacklisted:           ${annotatedBlacklisted} let through annotated (--include-blacklisted)`);
    } else {
      console.log(`Blacklisted:           ${totalFilteredBlacklist} skipped (blacklist)`);
    }
  }
  if (crossListings.length > 0) {
    console.log(`\n⚠️  Possible cross-listings (same JD text, different company) — warn only, nothing was dropped:`);
    for (const { offer, row, score } of crossListings) {
      console.log(`  - ${offer.company} — ${offer.title}`);
      console.log(`    ≈ ${Math.round(score * 100)}% of ${row.company} — ${row.title} (seen ${row.dateStr})`);
      console.log(`    ${offer.url}`);
      console.log(`    vs ${row.url}`);
    }
    console.log(`  If one side is an agency, apply through ONE channel only — a double submission burns both (#1596).`);
  }
  if (historyPolicy.recheckAfterDays != null) {
    console.log(`Recheck eligible:      ${dedupSnapshot.recheckEligible} old scan-history URL(s)`);
  }
  if (verify) {
    console.log(`Expired (verified):    ${expiredOffers.length} dropped`);
    console.log(`Rediscovered (moved):  ${migratedOffers.length} migrated`);
    console.log(`No apply control:      ${droppedOffers.length} dropped`);
    console.log(`Invalid (guarded):     ${invalidOffers.length} dropped`);
  }
  console.log(`New offers added:      ${verifiedOffers.length}`);

  // Trust validation summary (only when trust_filter is configured)
  if (config.trust_filter && config.trust_filter.enabled !== false && verifiedOffers.length > 0) {
    const trustHigh = verifiedOffers.filter(o => o.trustLevel === 'high').length;
    const trustMedium = verifiedOffers.filter(o => o.trustLevel === 'medium').length;
    const trustLow = verifiedOffers.filter(o => o.trustLevel === 'low').length;
    console.log(`Trust validation:      ${trustHigh} high, ${trustMedium} medium, ${trustLow} low`);
    // Flag breakdown
    const flagCounts: Record<string, number> = {};
    for (const o of verifiedOffers) {
      for (const f of trustFlagList(o)) {
        flagCounts[f] = (flagCounts[f] || 0) + 1;
      }
    }
    if (Object.keys(flagCounts).length > 0) {
      const parts = Object.entries(flagCounts).map(([k, v]) => `${k}: ${v}`);
      console.log(`Trust flags:           ${parts.join(', ')}`);
    }
  }

  if (agentHandoff.length > 0) {
    console.log(`Agent/WebSearch handoff: ${agentHandoff.length} compan${agentHandoff.length === 1 ? 'y' : 'ies'} not handled by zero-token providers`);
    for (const item of agentHandoff.slice(0, 25)) {
      const hint = item.query ? ` — ${item.query}` : '';
      console.log(`  • ${item.company} (${item.method})${hint}`);
    }
    if (agentHandoff.length > 25) {
      console.log(`  … ${agentHandoff.length - 25} more omitted; narrow with --company or inspect portals.yml`);
    }
  }

  const unreachableTargets = errors.filter((e) => e.kind === 'slug_gone');
  const networkTargets = errors.filter((e) => e.kind === 'network');
  const otherErrors = errors.filter((e) => e.kind !== 'slug_gone' && e.kind !== 'network');
  
  const STREAK_THRESHOLD = Number(config.portal_health_threshold) || 3;
  const nowStr = new Date().toISOString();
  const healthRecords = [];
  
  // Record each errored target under its real classifyFetchError kind. Before
  // this, only slug_gone/network were recorded and auth (401/403), server
  // (5xx), and unknown fell through to 'reachable' — so a portal WAF-403ing
  // every run was logged as healthy forever and never reached the 🚨 streak
  // escalation. The TSV status vocabulary is additive: auth/server/unknown
  // join the existing reachable|slug_gone|network|empty.
  const errorKindByCompany = new Map(
    errors.filter((e) => e.kind).map((e) => [e.company, e.kind])
  );
  for (const t of targets) {
    const isEmpty = emptyTargets.includes(t.name);

    let status = errorKindByCompany.get(t.name) || 'reachable';
    if (status === 'reachable' && isEmpty) status = 'empty';

    healthRecords.push({ timestamp: nowStr, company: t.name, status });
  }

  const pastHealth = await loadPortalHealthRuntime();
  const currentStreaks = computeConsecutiveFailures([...pastHealth, ...healthRecords]);

  const persistentlyDead: string[] = [];
  const newlyDeadSlug: ScanError[] = [];
  const newlyDeadNetwork: ScanError[] = [];
  
  // All error kinds can reach the 🚨 persistent list (auth/server/unknown
  // included — a WAF that 403s the scanner every run is coverage decay too).
  // Below threshold, only slug_gone/network keep their dedicated warnings;
  // auth/server/unknown stay in the one-off `Errors (N):` print below.
  for (const e of [...unreachableTargets, ...networkTargets, ...otherErrors.filter((x) => x.kind)]) {
    const streak = currentStreaks.get(e.company) || 1;
    if (streak >= STREAK_THRESHOLD) {
      if (!persistentlyDead.includes(e.company)) persistentlyDead.push(e.company);
    } else if (e.kind === 'slug_gone') {
      if (!newlyDeadSlug.some(x => x.company === e.company)) newlyDeadSlug.push(e);
    } else if (e.kind === 'network') {
      newlyDeadNetwork.push(e);
    }
  }

  if (persistentlyDead.length > 0) {
    console.log(`\n🚨 FIX NEEDED: ${persistentlyDead.length} target(s) have been unreachable for ${STREAK_THRESHOLD}+ runs:`);
    console.log(`   ${persistentlyDead.join(', ')}`);
    console.log(`   Run: node scripts/validation/verify-portals.mjs to check if the ATS migrated, or update their board slugs.`);
  }
  if (newlyDeadSlug.length > 0) {
    const names = newlyDeadSlug.map(x => x.company).join(', ');
    console.log(`\n⚠️  ${newlyDeadSlug.length} target(s) unreachable (slug?): ${names} — run: node scripts/validation/verify-portals.mjs`);
  }
  if (emptyTargets.length > 0) {
    console.log(`🟡 ${emptyTargets.length} target(s) live but empty: ${emptyTargets.join(', ')}`);
  }
  if (newlyDeadNetwork.length > 0) {
    console.log(`\nNetwork errors (${newlyDeadNetwork.length}):`);
    for (const e of newlyDeadNetwork) {
      console.log(`  ✗ ${e.company}: ${e.error}`);
    }
  }
  if (otherErrors.length > 0) {
    console.log(`\nErrors (${otherErrors.length}):`);
    for (const e of otherErrors) {
      console.log(`  ✗ ${e.company}: ${e.error}`);
    }
  }

  if (verifiedOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of verifiedOffers) {
      const trustSuffix = typeof o.trustScore === 'number' && o.trustScore < 100
        ? ` [Trust: ${o.trustScore}/100${Array.isArray(o.trustFlags) && o.trustFlags.length ? ' — ' + o.trustFlags.join(', ') : ''}]`
        : '';
      const blacklistSuffix = o.blacklisted ? ' [BLACKLISTED — on your do-not-apply list]' : '';
      console.log(`  + ${o.company} | ${o.title} | ${o.location || 'N/A'}${trustSuffix}${blacklistSuffix}`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log('\nResults saved to PostgreSQL (postings, scan_history)');
    }
  }

  // Persist this run's counters (#1604) — guarded exactly like the other
  // writes; a --dry-run must leave no trace.
  if (!dryRun) {
    await appendPortalHealthRuntime(healthRecords);
    await appendScanRunSummary({
      timestamp: new Date().toISOString(), status: 'completed',
      companies: summaryCompanies, boards: summaryBoards, found: totalFound,
      filteredTitle: totalFilteredTitle, filteredTier: totalFilteredTier,
      filteredLocation: totalFilteredLocation, filteredPostingAge: totalFilteredPostingAge,
      filteredSalary: totalFilteredSalary,
      filteredContent: totalFilteredContent, filteredCooldown: totalFilteredCooldown,
      dupes: totalDupes, newAdded: verifiedOffers.length, errors: errors.length,
      filteredBlacklist: totalFilteredBlacklist,
      filteredVisa: totalFilteredVisa,
      filteredPostedDate: totalFilteredPostedDate,
      filteredCountryEligibility: totalFilteredCountryEligibility,
    });
  }
  // The run completed (or was a dry run) — disarm the failure row.
  registerRunFailureSnapshot(null);

  console.log(`\n→ Run SCOPE pipeline to evaluate new offers.`);
}

// Only run main() when invoked directly (`node src/scan/legacy-scan.ts`), not when imported by tests.
// `|| ''` guards the case where Node is invoked without a script arg (e.g. `node -e`).
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch(async err => {
    console.error('Fatal:', err.message);
    await writeRunFailureRow('failed');
    process.exit(1);
  });
}
