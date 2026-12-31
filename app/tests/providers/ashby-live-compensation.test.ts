// tests/providers/ashby-live-compensation.test.ts — Taiga SCOPE Task #862. The Ashby adapter must read the compensation shape the live
// posting-api returns (compensation.compensationTiers[].components[], captured 2026-10-24 for board "openai" with includeCompensation=true)
// and the structured salary must reach compensation_bands: provider -> offer.salary -> Posting Enrichment -> store, on a temp DB.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from '../helpers.mjs';
import ashby, { parseCompensation } from '../../providers/ashby.ts';
import { DbDriver } from '../../src/db/driver.ts';
import { enrichPosting } from '../../src/posting-enrichment.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const component = (over: Record<string, unknown>) => ({ id: 'c', summary: '', compensationType: 'Salary', interval: '1 YEAR', currencyCode: 'USD', minValue: 250000, maxValue: 445000, ...over });
const liveJob = (components: unknown[], extra: Record<string, unknown> = {}) => ({
  id: '4747585e-c075-4d8e-8107-8903aa77f4a9', title: 'Research Engineer', location: 'San Francisco', jobUrl: 'https://jobs.ashbyhq.com/acme/4747585e-c075-4d8e-8107-8903aa77f4a9',
  publishedAt: '2026-10-01T00:00:00.000Z', descriptionPlain: 'Build research systems.',
  compensation: { compensationTierSummary: '$250K – $445K • Offers Equity', scrapeableCompensationSalarySummary: '$250K - $445K',
    compensationTiers: [{ id: 't', tierSummary: 'San Francisco $250K – $445K • Offers Equity', title: null, additionalInformation: null, components }], summaryComponents: [] },
  ...extra,
});
const OPENAI_SHAPE = [component({ compensationType: 'EquityCashValue', minValue: null, maxValue: null, summary: 'Offers Equity' }), component({})];

const dir = mkdtempSync(join(tmpdir(), 'scope-ashby-comp-'));
try {
  console.log('\nLive shape (compensationTiers/components)');
  const s = parseCompensation(liveJob(OPENAI_SHAPE));
  check(s?.min === 250000 && s?.max === 445000 && s?.currency === 'USD' && s?.period === 'year', 'the Salary component is read; the equity component is ignored; period is explicit (annual)', s);
  const hourly = parseCompensation(liveJob([component({ interval: '1 HOUR', minValue: 50, maxValue: 70 })]));
  check(hourly?.min === 104000 && hourly?.max === 145600 && hourly?.period === 'year', 'a non-annual interval is annualized from the source interval and reported as year', hourly);
  check(parseCompensation(liveJob([component({ compensationType: 'EquityCashValue' }), component({ compensationType: 'Bonus' })])) === null, 'no Salary component (equity/bonus only) => null, never promoted to salary');
  check(parseCompensation(liveJob([component({ minValue: null, maxValue: null })])) === null, 'a Salary component without amounts => null');
  check(parseCompensation(liveJob([component({ interval: '7 MOON' })])) === null, 'an unknown interval is not guessed');
  check(parseCompensation(liveJob([component({ interval: undefined })])) === null && parseCompensation(liveJob([component({ interval: '' })])) === null && parseCompensation(liveJob([component({ interval: null })])) === null, 'a tier Salary component without an interval fails closed (no annual default)');
  const mixed = parseCompensation(liveJob([component({ interval: undefined, minValue: 1, maxValue: 2 }), component({})]));
  check(mixed?.min === 250000 && mixed?.max === 445000, 'a tier without interval is skipped; a sibling with its own interval still counts', mixed);
  const tiers = parseCompensation({ compensation: { compensationTiers: [{ components: [component({ minValue: 200000, maxValue: 300000 })] }, { components: [component({ minValue: 180000, maxValue: 260000 })] }] } });
  check(tiers?.min === 180000 && tiers?.max === 300000 && tiers?.currency === 'USD', 'several Salary tiers in one currency => the envelope of the published amounts', tiers);
  check(parseCompensation({ compensation: { compensationTiers: [{ components: [component({}), component({ currencyCode: 'EUR' })] }] } }) === null, 'Salary components in different currencies are ambiguous => null');
  check(parseCompensation({ compensation: { compensationTiers: [] } }) === null && parseCompensation({ compensation: { compensationTiers: [{}] } }) === null, 'empty tiers/components => null');
  const flat = parseCompensation({ compensation: { interval: '1 YEAR', minValue: 90000, maxValue: 120000, currency: 'usd' } });
  check(flat?.min === 90000 && flat?.currency === 'USD', 'the earlier flat shape is still honoured', flat);
  check(parseCompensation({ compensation: { minValue: 80000, maxValue: 100000, currency: 'EUR' } })?.min === 80000, 'only the flat legacy shape keeps its historical one-year default');

  console.log('\nEnd to end: provider.fetch -> offer.salary -> enrichment -> compensation_bands (temp DB)');
  const payload = { jobs: [liveJob(OPENAI_SHAPE), liveJob([component({ compensationType: 'EquityCashValue' })], { id: '9d6a1111-0000-4000-8000-000000000002', title: 'Equity Only', jobUrl: 'https://jobs.ashbyhq.com/acme/9d6a1111-0000-4000-8000-000000000002' })] };
  const ctx = { fetchJson: async () => payload };
  const offers: any[] = await (ashby as any).fetch({ name: 'Acme', careers_url: 'https://jobs.ashbyhq.com/acme' }, ctx);
  check(offers.length === 2 && offers[0].salary?.min === 250000 && offers[0].salary?.period === 'year' && offers[1].salary === null, 'ashby.fetch() emits offer.salary for the priced job and null for the equity-only job', offers.map((o) => o.salary));

  const db = new DbDriver(join(dir, 'scope-test'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const snapshot = { contentType: 'application/json', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  const ids: number[] = [];
  for (const o of offers) {
    const r = await enrichPosting(db, { origin: 'ats', url: o.url, provider: 'ashby-api', company: o.company, title: o.title, description: o.description ?? null, compensation: o.salary, snapshot });
    ids.push(r.postingId!);
  }
  const bands = await db.query<{ posting_id: number; min_amount: number; max_amount: number; currency: string; period: string; fact_id: number | null }>('SELECT posting_id, min_amount, max_amount, currency, period, fact_id FROM compensation_bands ORDER BY id');
  check(bands.length === 1 && bands[0].posting_id === ids[0] && bands[0].min_amount === 250000 && bands[0].max_amount === 445000 && bands[0].currency === 'USD' && bands[0].period === 'year' && bands[0].fact_id !== null, 'the priced Ashby job persisted one annual USD band tied to its fact; the equity-only job none', bands);
  for (const o of offers) await enrichPosting(db, { origin: 'ats', url: o.url, provider: 'ashby-api', company: o.company, title: o.title, description: o.description ?? null, compensation: o.salary, snapshot });
  check((await db.query('SELECT id FROM compensation_bands')).length === 1, 'rerun of the same scan adds no duplicate band');
  await db.close();
} catch (e) {
  fail(`unexpected error: ${(e as Error).stack ?? e}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
