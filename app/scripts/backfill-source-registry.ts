#!/usr/bin/env node
// persistence-role: tool — operational CLI procedure under scripts/ (plan/apply/repair/rehearsal); not imported by product code
/**
 * scripts/backfill-source-registry.ts — one-time backfill of the `sources`
 * canonical PostgreSQL sources registry
 * from existing posting_sources
 * canonical_url values. Walks every distinct (company, canonical_url) pair
 * already in the DB through the same providers/_registry.mjs detect() logic
 * scan.mjs and gmail-intake use — never guesses a provider name from the
 * hostname string.
 *
 * Idempotent: upsertSource() is itself idempotent on (company_id, provider,
 * board_identifier), so re-running only refreshes last_seen_at.
 *
 * Usage: node scripts/backfill-source-registry.ts [--dry-run]
 */
import { DbDriver, runtimeDatabaseTarget } from '../src/db/driver.ts';
import { detectProviderForUrl, upsertSourceAsync } from '../lib/source-registry.ts';

const dryRun = process.argv.includes('--dry-run');
const db = new DbDriver(runtimeDatabaseTarget());

const rows = await db.query(`
  SELECT DISTINCT companies.id AS companyId, companies.name AS companyName, posting_sources.canonical_url AS url
  FROM posting_sources
  JOIN postings ON postings.id = posting_sources.posting_id
  JOIN companies ON companies.id = postings.company_id
  WHERE posting_sources.canonical_url IS NOT NULL
`);

const byUrl = new Map();
for (const domain of ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'myworkdayjobs.com', 'oraclecloud.com', 'smartrecruiters.com']) {
  byUrl.set(domain, 0);
}

let detected = 0;
let unresolved = 0;
let created = 0;
let refreshed = 0;
const unresolvedDomains = new Map();

for (const row of rows) {
  const hit = await detectProviderForUrl(row.url);
  if (!hit) {
    unresolved++;
    try {
      const host = new URL(row.url).hostname;
      unresolvedDomains.set(host, (unresolvedDomains.get(host) || 0) + 1);
    } catch { /* malformed url, skip domain tally */ }
    continue;
  }
  detected++;
  for (const domain of byUrl.keys()) {
    if (hit.endpoint?.includes(domain) || row.url.includes(domain)) {
      byUrl.set(domain, byUrl.get(domain) + 1);
    }
  }
  if (dryRun) continue;
  const result = await upsertSourceAsync(db, {
    companyId: row.companyId,
    provider: hit.providerId,
    boardIdentifier: hit.endpoint,
    endpoint: hit.endpoint,
    careersUrl: row.url,
    discoveryMethod: 'backfill',
  });
  if (result.created) created++; else refreshed++;
}

console.log(`Backfill complete${dryRun ? ' (dry run)' : ''}:`);
console.log(`  postings scanned: ${rows.length}`);
console.log(`  provider detected: ${detected}`);
console.log(`  unresolved (custom/unknown careers): ${unresolved}`);
console.log(`  provider breakdown: ${[...byUrl.entries()].map(([k, v]) => `${k}=${v}`).join(', ')}`);
if (!dryRun) console.log(`  sources created: ${created}, refreshed: ${refreshed}`);
if (unresolved > 0) {
  const top = [...unresolvedDomains.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log(`  top unresolved domains: ${top.map(([d, n]) => `${d}(${n})`).join(', ')}`);
}

await db.close();
