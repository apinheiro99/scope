// tests/posting-enrichment-compensation.test.ts — Taiga SCOPE Task #862. Source-published structured compensation reaches
// compensation_bands through the canonical enrichment boundary (created/duplicate/merged), once per distinct value; nothing is read
// from description prose and no requirement row is ever fabricated. Temp DB only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting, type PostingEnrichmentInput } from '../src/posting-enrichment.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-comp-'));
const snap = { contentType: 'application/json', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const base = (n: number, over: Partial<PostingEnrichmentInput> = {}): PostingEnrichmentInput => ({
  origin: 'ats', url: `https://jobs.ashbyhq.com/acme/00000000-0000-0000-0000-00000000000${n}`, provider: 'ashby', company: 'Acme', title: `Engineer ${n}`,
  description: 'Build things. The role pays well, around $999,999 a year, and requires 5 years of Rust.', snapshot: snap, ...over,
});

try {
  const db = new DbDriver(join(dir, 'scope-test'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const bands = (id: number) => db.query<{ min_amount: number | null; max_amount: number | null; currency: string | null; period: string | null; fact_id: number | null }>('SELECT min_amount, max_amount, currency, period, fact_id FROM compensation_bands WHERE posting_id = ? ORDER BY id', [id]);
  const count = async (t: string) => (await db.query<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`))[0].n;

  console.log('\nCreated: provider salary -> compensation_bands');
  const r1 = await enrichPosting(db, base(1, { compensation: { min: 150000, max: 190000, currency: 'usd' } }));
  const b1 = await bands(r1.postingId!);
  const fact = (await db.query<{ id: number }>('SELECT id FROM posting_facts WHERE posting_id = ?', [r1.postingId]))[0].id;
  check(r1.outcome === 'created' && b1.length === 1 && b1[0].min_amount === 150000 && b1[0].max_amount === 190000 && b1[0].currency === 'USD', 'min/max/currency preserved (currency normalised)', b1);
  check(b1[0].period === null && b1[0].fact_id === fact, 'period stays null when the source states none; band is tied to the created fact', b1);
  const desc = (await db.query<{ description: string }>('SELECT description FROM posting_facts WHERE posting_id = ?', [r1.postingId]))[0].description;
  check(desc === base(1).description, 'the description stays the full JD, untouched');

  console.log('\nHonest absence');
  const r2 = await enrichPosting(db, base(2));
  check(r2.outcome === 'created' && (await bands(r2.postingId!)).length === 0, 'no salary => no band, and the "$999,999" in the prose is never parsed');
  const r3 = await enrichPosting(db, base(3, { compensation: { min: null, max: null, currency: 'USD' } }));
  const r4 = await enrichPosting(db, base(4, { compensation: { min: Number.NaN, max: -5, currency: 'USD' } }));
  check((await bands(r3.postingId!)).length === 0 && (await bands(r4.postingId!)).length === 0, 'a salary without a usable amount stores nothing');
  check((await count('requirements')) === 0, 'prose that mentions requirements never creates requirement rows');

  console.log('\nPeriod only when the source states it');
  const r5 = await enrichPosting(db, base(5, { compensation: { min: 40, max: 60, currency: 'EUR', period: 'Hour' } }));
  check((await bands(r5.postingId!))[0]?.period === 'hour', 'a stated period is preserved', await bands(r5.postingId!));

  console.log('\nRerun / merge / change');
  const again = await enrichPosting(db, base(1, { compensation: { min: 150000, max: 190000, currency: 'USD' } }));
  check(again.outcome === 'duplicate' && again.postingId === r1.postingId && (await bands(r1.postingId!)).length === 1, 'rerun of an unchanged source => duplicate, still one band', again);
  const merged = await enrichPosting(db, base(1, { provider: 'getro', compensation: { min: 150000, max: 190000, currency: 'USD' } }));
  check(merged.outcome === 'merged' && merged.postingId === r1.postingId && (await bands(r1.postingId!)).length === 1, 'the same job from another source => merged, no duplicate band', merged);
  const changed = await enrichPosting(db, base(1, { compensation: { min: 160000, max: 200000, currency: 'USD' } }));
  check(changed.outcome === 'duplicate' && (await bands(r1.postingId!)).length === 2, 'a value the source changed is a new band (history), identity unchanged', await bands(r1.postingId!));
  const late = await enrichPosting(db, base(2, { compensation: { min: 90000, max: 110000, currency: 'USD' } }));
  check(late.outcome === 'duplicate' && (await bands(r2.postingId!)).length === 1, 'a known posting that now publishes a salary gets its band on the next scan (fact link null)', await bands(r2.postingId!));
  check((await count('postings')) === 5, 'identity/dedup outcomes unchanged: five postings, none created by the reruns');
  await db.close();
} catch (e) {
  fail(`unexpected error: ${(e as Error).stack ?? e}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
