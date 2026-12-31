// tests/promotion-requires-description.test.ts — Inbox audit 2026-10-14: verified identity/liveness alone does not make a posting eligible.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { persistVerifiedRetrieval } from '../src/retrieval-retry-worker.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-promo-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
  const db = new DbDriver(join(dir, 'p.db'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const mk = async (n: number) => {
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.exec("UPDATE postings SET onboarding_hold = 'provider_canary' WHERE id = ?", [id]);
    return { id, postingId: id, url: `https://jobs.example.org/${n}` };
  };
  const out = (description: string) => ({ outcome: 'verified', reason: 'title_match', accepted: true, stage: 'http', retrievalUrl: '', attempts: [], evidence: {},
    page: { structured: true, titles: ['x'], textLength: 900, descriptionLength: description.length, text: description, description, descriptionSource: 'json-ld', company: 'Acme' } }) as never;
  const holdOf = async (id: number) => (await db.query<{ h: string | null }>('SELECT onboarding_hold AS h FROM postings WHERE id = ?', [id]))[0].h;
  const teaser = await mk(1), full = await mk(2);
  const slug = (await enrichPosting(db, { origin: 'ats', url: 'https://acme.wd1.myworkdayjobs.com/site/job/R9', provider: 'x', company: 'acme', title: 'Role 9', snapshot: snap })).postingId!;
  await db.exec("UPDATE postings SET onboarding_hold = 'provider_canary' WHERE id = ?", [slug]);
  const now = new Date().toISOString();
  await persistVerifiedRetrieval(db, teaser, out('Short teaser text only.'), now);
  await persistVerifiedRetrieval(db, full, out('A substantive job description. '.repeat(12)), now);
  check((await holdOf(teaser.id)) === 'description_insufficient', 'a verified posting with a teaser stays held with its own reason');
  await persistVerifiedRetrieval(db, { id: slug, postingId: slug, url: 'https://acme.wd1.myworkdayjobs.com/site/job/R9' }, { ...(out('A substantive job description. '.repeat(12)) as object), page: { structured: true, titles: ['x'], textLength: 900, descriptionLength: 400, text: 'x', description: 'A substantive job description. '.repeat(12), descriptionSource: 'json-ld', company: 'acme' } } as never, now);
  check((await holdOf(slug)) === 'company_noncanonical', 'a verified posting whose company is still a tenant slug stays held');
  check((await holdOf(full.id)) === null, 'a verified posting with a substantive description is released');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
