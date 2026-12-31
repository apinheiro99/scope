// tests/posting-facts-backfill.test.ts — Task #874 / Issue #873. Carry-forward backfill of title/location hidden by pre-#871 latest rows.
// Temp DB only; never the operational scope-test.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { appendFactRow, latestFacts } from '../src/posting-store.ts';
import { applyBackfill, countGaps, findCandidates } from '../src/posting-facts-backfill.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-facts-backfill-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
  const db = new DbDriver(join(dir, 'b.db'));
  const n = { v: 0 };
  const mk = async () => {
    n.v += 1;
    const r = await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n.v}`, provider: 'x', company: 'Acme', title: `Seed ${n.v}`, location: null, snapshot: snap });
    await db.exec('DELETE FROM posting_facts WHERE posting_id = ?', [r.postingId!]); // temp DB: start each posting with only the facts the case needs
    return r.postingId!;
  };
  const add = (postingId: number, o: { title?: string | null; location?: string | null; description?: string | null; extra?: unknown; snapshotId?: number | null }) =>
    appendFactRow(db, { postingId, title: o.title ?? null, location: o.location ?? null, description: o.description ?? null, companyName: 'Acme', extraJson: o.extra, extractionMethod: 'heuristic', snapshotId: o.snapshotId ?? null });
  const facts = (id: number) => db.query<{ id: number; title: string | null; location: string | null; description: string | null; extra_json: string | null; snapshot_id: number | null; extraction_method: string }>('SELECT id, title, location, description, extra_json, snapshot_id, extraction_method FROM posting_facts WHERE posting_id = ? ORDER BY id', [id]);
  const hash = async (sql: string) => createHash('sha256').update(JSON.stringify(await db.query(sql))).digest('hex');

  // A: title only missing; B: location only; C: both from the SAME fact; D: both from DIFFERENT facts; E: non-empty current kept; F: whitespace; G: no proof; H: malformed
  const A = await mk(); await add(A, { title: 'Role A', location: 'NYC' }); await add(A, { location: 'NYC', description: 'dA' });
  const B = await mk(); await add(B, { title: 'Role B', location: 'Boston' }); await add(B, { title: 'Role B', description: 'dB' });
  const C = await mk(); await add(C, { title: 'Role C', location: 'Austin' }); await add(C, { description: 'dC' });
  const D = await mk(); await add(D, { title: 'Role D' }); await add(D, { location: 'Denver' }); await add(D, { description: 'dD' });
  const E = await mk(); await add(E, { title: 'Old E', location: 'Old City' }); await add(E, { title: 'New E', location: 'New City', description: 'dE' });
  const F = await mk(); await add(F, { title: '  ', location: 'Miami' }); await add(F, { title: 'Role F', location: '   ' });
  const G = await mk(); await add(G, { description: 'only description' }); await add(G, { description: 'again' });
  const H = await mk(); await add(H, { title: 'Role H' }); await add(H, { description: 'dH', extra: { x: 1 } });
  await db.exec("UPDATE posting_facts SET extra_json = '{not json' WHERE posting_id = ? AND description = 'dH'", [H]);

  const cands = await findCandidates(db);
  check(cands.some((c) => c.postingId === H) && !cands.some((c) => c.postingId === G || c.postingId === E), 'candidates: proven gaps found, no-proof and non-empty current excluded', cands.map((c) => c.postingId));

  // malformed extra_json fails closed with no partial append
  const factsBefore = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM posting_facts'))[0].n);
  let threw = false;
  try { await applyBackfill(db); } catch { threw = true; }
  const factsAfterFail = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM posting_facts'))[0].n);
  check(threw && factsAfterFail === factsBefore, 'malformed extra_json => fail closed, rollback leaves no partial append', { threw, factsBefore, factsAfterFail });

  // fix H's malformed row, take protected signatures, then run
  await db.exec("UPDATE posting_facts SET extra_json = NULL WHERE posting_id = ?", [H]);
  const sigPostings = await hash('SELECT * FROM postings ORDER BY id');
  const sigSources = await hash('SELECT * FROM posting_sources ORDER BY id');
  const sigHuman = await hash('SELECT * FROM applications ORDER BY id');
  const maxBefore = Number((await db.query<{ m: number }>('SELECT MAX(id) AS m FROM posting_facts'))[0].m);
  const historyBefore = await hash(`SELECT * FROM posting_facts WHERE id <= ${maxBefore} ORDER BY id`);
  const gaps = await countGaps(db);
  const run = await applyBackfill(db);
  check(run.inserted === gaps.candidates && run.candidates === 0 && run.titleGaps === 0 && run.locationGaps === 0, 'every repairable gap is repaired; zero remain', { gaps, run });

  const lA = (await latestFacts(db, A)) as { title: string; location: string; description: string };
  check(lA.title === 'Role A' && lA.location === 'NYC' && lA.description === 'dA', 'title-only carry keeps the other fields', lA);
  const lB = (await latestFacts(db, B)) as { title: string; location: string };
  check(lB.title === 'Role B' && lB.location === 'Boston', 'location-only carry', lB);
  const fC = await facts(C); const eC = JSON.parse(fC[fC.length - 1].extra_json!).carriedForward;
  check(fC[fC.length - 1].title === 'Role C' && fC[fC.length - 1].location === 'Austin' && eC.fromFactId === fC[0].id && eC.fields.join() === 'title,location' && eC.fromFactIds === undefined, 'both from the same fact: #871 shape (fields + fromFactId)', eC);
  const fD = await facts(D); const eD = JSON.parse(fD[fD.length - 1].extra_json!).carriedForward;
  check(eD.fromFactId === undefined && eD.fromFactIds.title === fD[0].id && eD.fromFactIds.location === fD[1].id, 'different sources: no false singular source, per-field fromFactIds', eD);
  const lE = (await latestFacts(db, E)) as { title: string; location: string };
  check(lE.title === 'New E' && lE.location === 'New City' && (await facts(E)).length === 2, 'non-empty current value is preserved and no row is appended', lE);
  const lF = (await latestFacts(db, F)) as { title: string; location: string };
  check(lF.title === 'Role F' && lF.location === 'Miami', 'whitespace counts as missing, whitespace is not proof', lF);
  check((await facts(G)).length === 2, 'no historical proof => no write');
  const fA = await facts(A); const last = fA[fA.length - 1];
  check(last.snapshot_id === fA[1].snapshot_id && last.extraction_method === 'heuristic' && last.description === 'dA', 'other fields of the latest row are copied exactly (snapshot, method, description)');

  check(await hash(`SELECT * FROM posting_facts WHERE id <= ${maxBefore} ORDER BY id`) === historyBefore, 'earlier fact rows are byte-identical (history preserved)');
  check(sigPostings === await hash('SELECT * FROM postings ORDER BY id') && sigSources === await hash('SELECT * FROM posting_sources ORDER BY id') && sigHuman === await hash('SELECT * FROM applications ORDER BY id'), 'postings (title/updated_at), posting_sources/canonical_url and applications unchanged');

  const again = await applyBackfill(db);
  check(again.inserted === 0, 'rerun inserts zero rows (idempotent)', again.inserted);
  await db.close();
} catch (e) {
  fail(`unexpected error: ${(e as Error).stack ?? e}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
