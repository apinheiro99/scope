// tests/verified-retrieval-carry-forward.test.ts — Issue #871 / Task #477. A verified retrieval writes a new LATEST facts row; it must
// not hide the title/location already known, must not invent any, and must say what it carried. Temp DB only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { persistVerifiedRetrieval } from '../src/retrieval-retry-worker.ts';
import { latestFacts } from '../src/posting-store.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-carry-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const JD = 'A substantive job description. '.repeat(12);
const out = (company: string | null = 'Acme') => ({ outcome: 'verified', reason: 'title_match', accepted: true, stage: 'http', retrievalUrl: '', attempts: [], evidence: {},
  page: { structured: true, titles: ['Whatever the page says'], textLength: 900, descriptionLength: JD.length, text: JD, description: JD, descriptionSource: 'json-ld', company } }) as never;
try {
  const db = new DbDriver(join(dir, 'c.db'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const mk = async (n: number, location: string | null) => {
    const r = await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n}`, provider: 'x', company: 'Acme', title: n === 3 ? '' : `Role ${n}`, location, snapshot: snap });
    return { id: r.postingId!, postingId: r.postingId!, url: `https://jobs.example.org/${n}` };
  };
  const now = new Date().toISOString();
  const facts = async (id: number) => db.query<{ id: number; title: string | null; location: string | null; description: string | null; extraction_method: string; extra_json: string | null }>('SELECT id, title, location, description, extraction_method, extra_json FROM posting_facts WHERE posting_id = ? ORDER BY id', [id]);

  const a = await mk(1, 'New York, NY');
  await persistVerifiedRetrieval(db, a, out(), now);
  const fa = await facts(a.id);
  const la = (await latestFacts(db, a.id)) as { title: string; location: string; description: string };
  check(fa.length === 2 && la.title === 'Role 1' && la.location === 'New York, NY' && la.description === JD, 'prior title/location + new description only => the latest row keeps title and location', la);
  const extra = JSON.parse(fa[1].extra_json ?? '{}');
  check(fa[1].extraction_method === 'heuristic' && extra.carriedForward?.fields?.join() === 'title,location' && extra.carriedForward?.fromFactId === fa[0].id, 'the carry is declared (fields + source fact) and the row stays heuristic, not source-published', extra);
  check(fa[0].title === 'Role 1' && fa[0].description === null, 'the earlier row is untouched (history preserved)');

  const b = await mk(2, null);
  await persistVerifiedRetrieval(db, b, out(), now);
  const lb = (await latestFacts(db, b.id)) as { title: string; location: string | null };
  check(lb.title === 'Role 2' && lb.location === null, 'no prior location => stays null, nothing fabricated', lb);

  const d = await mk(5, null);
  const withPlace = out() as { page: Record<string, unknown> };
  withPlace.page.location = 'Austin, TX, US';
  await persistVerifiedRetrieval(db, d, withPlace as never, now);
  check(((await latestFacts(db, d.id)) as { location: string }).location === 'Austin, TX, US', "no prior location => the page's JSON-LD jobLocation is stored");

  const c = await mk(3, null);
  await persistVerifiedRetrieval(db, c, out(), now);
  const lc = (await latestFacts(db, c.id)) as { title: string | null; location: string | null };
  const ec = (await facts(c.id))[1];
  check(lc.title === null && lc.location === null && ec.extra_json === null, 'no prior title/location at all => null and no carriedForward marker', lc);

  await persistVerifiedRetrieval(db, a, out(), now);
  const fa2 = await facts(a.id);
  const la2 = (await latestFacts(db, a.id)) as { title: string; location: string };
  check(la2.title === 'Role 1' && la2.location === 'New York, NY' && JSON.parse(fa2[2].extra_json ?? '{}').carriedForward.fromFactId === fa2[1].id, 'a rerun keeps the values and chains the carry to the previous latest row', fa2.map((f) => f.id));

  const nul = await mk(4, 'Boston, MA');
  await persistVerifiedRetrieval(db, nul, { ...(out() as object), page: undefined } as never, now);
  check((await facts(nul.id)).length === 1, 'a verified outcome without a page writes no fact (unchanged)');
  const before = (await db.query<{ c: string | null }>('SELECT canonical_url c FROM posting_sources WHERE posting_id = ?', [a.id]))[0].c;
  check(before === 'https://jobs.example.org/1', 'identity/canonical_url untouched');
  await db.close();
} catch (e) {
  fail(`unexpected error: ${(e as Error).stack ?? e}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
