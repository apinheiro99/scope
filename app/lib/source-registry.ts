// lib/source-registry.ts — dynamic, DB-backed source-discovery registry
// (lib/scope-db.mjs migration v11). Reuses the existing pluggable provider
// layer (providers/_registry.mjs, the same loader/detector scan.mjs already
// uses) instead of reimplementing ATS detection — this module only adds the
// upsert/query layer on top of the `sources` table.

// @ts-expect-error no .d.ts for this untyped .mjs lib
import { loadProviders, resolveProvider } from '../providers/_registry.mjs';
import path from 'path';
import { fileURLToPath } from 'url';
// @ts-expect-error no .d.ts for this untyped .mjs lib
import { systemClock } from './clock-port.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDERS_DIR = path.join(__dirname, '..', 'providers');

type Clock = { nowIso(): string };
type SourceInput = {
  companyId: number; provider: string; boardIdentifier?: string | null; endpoint?: string | null; careersUrl?: string | null;
  discoveryMethod: 'gmail' | 'backfill' | 'discover-ats' | 'manual'; discoverySignal?: string | null;
  discoveryEvidence?: string | null; confirmationEvidence?: string | null;
};
type ScanResult = { status: string; error?: string | null };

function nowIso(clock: Clock) { return clock.nowIso(); }

let cachedProviders: Map<string, any> | null = null;
/** Lazily loads and caches the provider plugin map (same plugins scan.mjs uses). */
export async function getProviders(): Promise<Map<string, any>> {
  if (!cachedProviders) cachedProviders = await loadProviders(PROVIDERS_DIR);
  return cachedProviders!;
}

/**
 * Detects the ATS provider for a URL by routing it through the same
 * detect() plugins scan.mjs already uses. Returns null when no provider
 * recognizes it — never guesses a provider name from the hostname string.
 */
export async function detectProviderForUrl(url?: string | null): Promise<{ providerId: string; endpoint: string | null } | null> {
  if (!url) return null;
  const providers = await getProviders();
  for (const provider of providers.values()) {
    const board = await provider.boardOfPosting?.(url).catch(() => null);
    if (board) return { providerId: provider.id, endpoint: board };
  }
  const entry = { name: url, careers_url: url };
  const result = resolveProvider(entry, providers, { skipIds: ['local-parser'] });
  if (!result || result.error || !result.provider) return null;
  let hit;
  try {
    hit = result.provider.detect?.(entry);
  } catch {
    return null;
  }
  if (!hit) return null;
  return { providerId: result.provider.id, endpoint: hit.url || null };
}

/**
 * Registers or refreshes a company's source. Provenance-aware: a lower-
 * confidence discovery method never overwrites an existing row's provider/
 * endpoint — it only touches last_seen_at. Only an exact (company, provider,
 * board_identifier) match is treated as "the same source"; anything else
 * (e.g. a company migrating ATS) inserts a new row, preserving history.
 * A new row starts `proposed` (provider 'unknown' -> `unsupported`): finding a source never makes it
 * scannable (Story #196). Only the explicit promotion in src/source-discovery-store.ts enables one.
 */
export function upsertSource(conn: any, opts: SourceInput, clock: Clock = systemClock) {
  const { companyId, provider, boardIdentifier = null, endpoint = null, careersUrl = null, discoveryMethod, discoverySignal = null, discoveryEvidence = null, confirmationEvidence = null } = opts;
  if (!companyId || !provider || !discoveryMethod) {
    throw new Error('upsertSource: companyId, provider, discoveryMethod are required');
  }
  const ts = nowIso(clock);
  const existing = conn.prepare(
    `SELECT id FROM sources WHERE company_id = ? AND provider = ? AND board_identifier IS ?`
  ).get(companyId, provider, boardIdentifier);
  if (existing) {
    conn.prepare(`UPDATE sources SET last_seen_at = ? WHERE id = ?`).run(ts, existing.id);
    return { id: existing.id, created: false };
  }
  const registryStatus = provider === 'unknown' ? 'unsupported' : 'proposed';
  const confirmedAt = confirmationEvidence ? ts : null;
  const result = conn.prepare(
    `INSERT INTO sources (company_id, provider, board_identifier, endpoint, careers_url, discovery_method, registry_status,
                          discovery_signal, discovery_evidence, confirmed_at, confirmation_evidence, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(companyId, provider, boardIdentifier, endpoint, careersUrl, discoveryMethod, registryStatus,
        discoverySignal, discoveryEvidence, confirmedAt, confirmationEvidence, ts, ts);
  return { id: Number(result.lastInsertRowid), created: true };
}

/** PostgreSQL-capable source upsert used by the production runtime after the PostgreSQL cutover. */
export async function upsertSourceAsync(conn: any, opts: SourceInput, clock: Clock = systemClock) {
  const { companyId, provider, boardIdentifier = null, endpoint = null, careersUrl = null, discoveryMethod, discoverySignal = null, discoveryEvidence = null, confirmationEvidence = null } = opts;
  if (!companyId || !provider || !discoveryMethod) {
    throw new Error('upsertSourceAsync: companyId, provider, discoveryMethod are required');
  }
  const ts = nowIso(clock);
  const existing = await conn.query(
    `SELECT id FROM sources
      WHERE company_id = ? AND provider = ? AND board_identifier IS NOT DISTINCT FROM ?`,
    [companyId, provider, boardIdentifier],
  );
  if (existing[0]) {
    await conn.exec('UPDATE sources SET last_seen_at = ? WHERE id = ?', [ts, existing[0].id]);
    return { id: Number(existing[0].id), created: false };
  }
  const registryStatus = provider === 'unknown' ? 'unsupported' : 'proposed';
  const confirmedAt = confirmationEvidence ? ts : null;
  const inserted = await conn.query(
    `INSERT INTO sources
       (company_id, provider, board_identifier, endpoint, careers_url, discovery_method, registry_status,
        discovery_signal, discovery_evidence, confirmed_at, confirmation_evidence, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
    [companyId, provider, boardIdentifier, endpoint, careersUrl, discoveryMethod, registryStatus,
     discoverySignal, discoveryEvidence, confirmedAt, confirmationEvidence, ts, ts],
  );
  return { id: Number(inserted[0].id), created: true };
}

export function recordScanResult(conn: any, sourceId: number, { status, error = null }: ScanResult, clock: Clock = systemClock) {
  const ts = nowIso(clock);
  conn.prepare(
    `UPDATE sources SET scan_status = ?, last_scan_at = ?, last_error = ? WHERE id = ?`
  ).run(status, ts, error, sourceId);
}

/** Lists sources promoted to `enabled` (the registry is the list of what to scan), joined with their company name, for the scanner to consume. */
export function listEnabledSources(conn: any) {
  return conn.prepare(
    `SELECT sources.id, sources.provider, sources.board_identifier AS "boardIdentifier",
            sources.endpoint, sources.careers_url AS "careersUrl", sources.scan_status AS "scanStatus",
            companies.id AS "companyId", companies.name AS "companyName"
     FROM sources
     JOIN companies ON companies.id = sources.company_id
     WHERE sources.registry_status = 'enabled'`
  ).all();
}

/** Career pages with no known job system, in the shape of a registry source read by the `career-site` provider. */
export async function listCareerSitesAsync(conn: any) {
  return conn.query(
    `SELECT sources.id, 'career-site' AS provider, sources.careers_url AS endpoint, sources.careers_url AS "careersUrl",
            companies.name AS "companyName"
     FROM sources JOIN companies ON companies.id = sources.company_id
     WHERE sources.registry_status = 'unsupported' AND sources.careers_url <> ''`
  );
}

/** PostgreSQL-capable async variants used by the runtime cutover. */
export async function listEnabledSourcesAsync(conn: any) {
  return conn.query(
    `SELECT sources.id, sources.provider, sources.board_identifier AS "boardIdentifier",
            sources.endpoint, sources.careers_url AS "careersUrl", sources.scan_status AS "scanStatus",
            companies.id AS "companyId", companies.name AS "companyName"
     FROM sources JOIN companies ON companies.id = sources.company_id
     WHERE sources.registry_status = 'enabled'`
  );
}

export async function recordScanResultAsync(conn: any, sourceId: number, { status, error = null }: ScanResult, clock: Clock = systemClock) {
  await conn.exec("UPDATE sources SET scan_status = ?, last_scan_at = ?, last_error = ? WHERE id = ?", [status, nowIso(clock), error, sourceId]);
}
