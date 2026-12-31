// tests/lane-strategy-structured-data.test.ts — a lane with no strategy is offered the JSON-LD reader as an ordinary submitted Strategy.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { ensureLane, nextLaneStrategy, recordStrategyAttemptFailed } from '../src/lane-strategy-catalog.ts';
import { offerStructuredDataStrategy, structuredDataStrategy } from '../src/lane-strategy-submission.ts';
import { runRecipe } from '../src/recipe-engine.ts';
import { extractPageFields } from '../src/retrieval-page-fields.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const LANE = 'gen.example.org';
const NOW = '2026-12-27T00:00:00.000Z';
const read = (html: string) => runRecipe(structuredDataStrategy(LANE), { fingerprint: 'f' }, { text: '', json: extractPageFields(html).jobPosting });

const ld = JSON.stringify({ '@type': 'JobPosting', title: 'Engineer', hiringOrganization: { name: 'Acme' } });
check(read(`<script type="application/ld+json">${ld}</script>`).missing.length === 0, 'a JSON-LD JobPosting page is read completely');
check(read('<h1>Engineer at Acme</h1>').missing.length === 2, 'a page without structured data does not satisfy the Strategy');

const dir = mkdtempSync(join(tmpdir(), 'scope-structured-strategy-'));
try {
  const db = new DbDriver(join(dir, 's.db'));
  await ensureLane(db, LANE, NOW);
  await offerStructuredDataStrategy(db, LANE, NOW);
  const next = (await nextLaneStrategy(db, LANE))!;
  check(next.specJson !== undefined, 'a lane with nothing gets it as the next Strategy to prove');
  await recordStrategyAttemptFailed(db, LANE, { ...next, kind: 'recipe', reason: 'strategy_mismatch', runId: 1 }, NOW);
  await offerStructuredDataStrategy(db, LANE, NOW);
  check((await nextLaneStrategy(db, LANE))?.specJson === undefined, 'once failed it is not offered again in the cycle');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
