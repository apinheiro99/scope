// tests/company-canonical-name.test.ts — Task #662 (Epic #608): a slug company is replaced by the employer's own name from a verified structured page.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { canonicalizeCompanyName } from '../src/company-store.ts';
import { hostMentionsCompany } from '../src/posting-identity-guard.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-company-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
  const db = new DbDriver(join(dir, 'c.db'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const mk = async (n: number, url: string, company: string) =>
    (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company, title: `Role ${n}`, snapshot: snap })).postingId!;
  const a = await mk(1, 'https://ngc.wd1.myworkdayjobs.com/site/job/R1', 'ngc');
  const b = await mk(2, 'https://ngc.wd1.myworkdayjobs.com/site/job/R2', 'ngc');
  const nameOf = async (id: number) => (await db.query<{ name: string }>('SELECT c.name FROM postings p JOIN companies c ON c.id = p.company_id WHERE p.id = ?', [id]))[0].name;
  const url = 'https://ngc.wd1.myworkdayjobs.com/site/job/R1';

  check(!(await canonicalizeCompanyName(db, { postingId: a, url }, { company: 'Northrop Grumman', structured: false }, hostMentionsCompany)).changed && (await nameOf(a)) === 'ngc', 'an unstructured page never renames');
  const r = await canonicalizeCompanyName(db, { postingId: a, url }, { company: 'Northrop Grumman', structured: true }, hostMentionsCompany);
  check(r.changed && (await nameOf(a)) === 'Northrop Grumman' && (await nameOf(b)) === 'Northrop Grumman', 'a structured page renames the slug company in place; sibling postings follow');
  check(!(await canonicalizeCompanyName(db, { postingId: a, url }, { company: 'Other Name', structured: true }, hostMentionsCompany)).changed, 'a proper name is never overwritten');

  const real = await mk(3, 'https://jobs.ashbyhq.com/acme/abc', 'Acme Inc');
  check(!(await canonicalizeCompanyName(db, { postingId: real, url: 'https://jobs.ashbyhq.com/acme/abc' }, { company: 'Acme Incorporated', structured: true }, hostMentionsCompany)).changed, 'a non-slug company is untouched');

  const eUrl = 'https://jobs.elastic.co/jobs?gh_jid=8412102&gh_jid=8412102';
  const e = await mk(6, eUrl, 'elastic');
  check((await canonicalizeCompanyName(db, { postingId: e, url: eUrl }, { company: 'Elastic elastic', structured: true }, hostMentionsCompany)).changed && (await nameOf(e)) === 'Elastic', 'a structured display-name + slug echo on the real host collapses to the display name instead of leaving an eternal slug hold');
  const c = await mk(4, 'https://boeing.wd1.myworkdayjobs.com/x/job/J1', 'boeing');
  const d = await mk(5, 'https://other.example.org/j', 'The Boeing Company');
  const m = await canonicalizeCompanyName(db, { postingId: c, url: 'https://boeing.wd1.myworkdayjobs.com/x/job/J1' }, { company: 'The Boeing Company', structured: true }, hostMentionsCompany);
  check(m.changed && (await nameOf(c)) === 'The Boeing Company' && (await nameOf(d)) === 'The Boeing Company', 'when the proper name exists the posting is re-pointed to it');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
