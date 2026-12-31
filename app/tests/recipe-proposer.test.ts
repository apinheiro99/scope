// tests/recipe-proposer.test.ts — Taiga SCOPE Task #663: blind draft proposal from raw live/gone evidence.
import { pass, fail } from './helpers.mjs';
import { proposeRecipe, visibleText } from '../src/recipe-proposer.ts';
import { validateRecipe } from '../src/provider-recipe.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const live = (n: number) => ({ label: 'live' as const, text: `<html><script>x</script><body>Senior Engineer ${n} build systems apply now</body></html>` });
const gone = (n: number) => ({ label: 'gone' as const, text: `<html><body>Page ${n} Sorry, this opening was withdrawn by the employer.</body></html>` });
check(visibleText('<script>a</script><b>Hi&nbsp;There</b>') === 'hi there', 'visibleText strips scripts and tags');
const p = proposeRecipe('x.example', [live(1), live(2), live(3), gone(1), gone(2), gone(3)]);
check(p.spec !== null && validateRecipe(p.spec).ok && p.coverage === 1, 'distinguishing phrase proposed as a valid draft');
check(proposeRecipe('x.example', [live(1), gone(1)]).spec === null, 'too little evidence proposes nothing');
const same = proposeRecipe('x.example', [live(1), live(2), live(3), { label: 'gone', text: live(4).text }, { label: 'gone', text: live(5).text }, { label: 'gone', text: live(6).text }]);
check(same.spec === null, 'identical live/gone pages yield no draft');
