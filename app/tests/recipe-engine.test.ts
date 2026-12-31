// tests/recipe-engine.test.ts — Taiga SCOPE Task #662: one generic interpreter, two providers, two recipes; evidence carries recipe id/version.
import { pass, fail } from './helpers.mjs';
import { runRecipe } from '../src/recipe-engine.ts';
import { buildEvidence } from '../src/retrieval-evidence.ts';
import type { RecipeSpec } from '../src/provider-recipe.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const jpmc: RecipeSpec = { schemaVersion: 1, provider: 'jpmc.fa.oraclecloud.com', steps: [
  { op: 'extract', field: 'title', pattern: '<h1[^>]*>([^<]+)</h1>' },
  { op: 'signal', name: 'expired_text_explicit', contains: 'this job is no longer available' }] };
const gh: RecipeSpec = { schemaVersion: 1, provider: 'boards.greenhouse.io', steps: [
  { op: 'extract', field: 'title', jsonPath: 'title' }, { op: 'extract', field: 'company', jsonPath: 'company.name' },
  { op: 'signal', name: 'closed', pattern: 'position (has been )?filled' }] };

const a = runRecipe(jpmc, { id: 1, version: 3 }, { text: '<h1>Python AWS Software Engineer III</h1><p>This job is no longer available</p>' });
check(a.ok && a.fields.title === 'Python AWS Software Engineer III' && a.signals.includes('expired_text_explicit') && a.recipe.version === 3, 'the same engine reads a JPMC/Oracle page from its recipe');
const b = runRecipe(gh, { id: 2, version: 1 }, { text: '', json: { title: 'Data Engineer', company: { name: 'Acme' } } });
check(b.ok && b.fields.title === 'Data Engineer' && b.fields.company === 'Acme' && b.signals.length === 0, 'and a Greenhouse structured payload from another recipe');
const c = runRecipe(jpmc, { id: 1, version: 3 }, { text: '<div>layout changed</div>' });
check(c.ok && c.missing.includes('title') && c.signals.length === 0, 'a changed layout is diagnosed as selector missing, not as expired');
check(!runRecipe({ ...jpmc, steps: [{ op: 'select', eval: 'x' } as never] }, { id: 9, version: 1 }, { text: '' }).ok, 'an invalid recipe is never executed');
const ev = buildEvidence({ stage: 'http', outcome: 'listing_or_expired', reason: 'expired_text_explicit', recipe: { id: 1, version: 3 } } as never);
check(ev.recipe?.id === 1 && ev.recipe.version === 3, 'the evidence record carries recipe id and version');
