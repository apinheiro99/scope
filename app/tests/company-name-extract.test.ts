// tests/company-name-extract.test.ts — Issue #667: the engine's extract primitive reads the employer name from the description,
// accepted only when consistent with the stored tenant slug.
import { pass, fail } from './helpers.mjs';
import { extractCompanyName, consistentWithSlug } from '../src/company-name-extract.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const nameOf = (text: string, slug: string) => extractCompanyName(text, slug)?.name ?? null;

check(nameOf('RELOCATION ASSISTANCE: may be available. Description At Northrop Grumman, our employees have incredible opportunities.', 'ngc') === 'Northrop Grumman', 'slug "ngc" -> "Northrop Grumman" (initials + one letter)');
check(nameOf('Job Description At General Motors, our product teams are redefining mobility.', 'generalmotors') === 'General Motors', 'slug "generalmotors" -> "General Motors" (same letters)');
check(nameOf('Ready? At&nbsp; Coinbase , we are uncompromising on our mission.', 'coinbase') === 'Coinbase', 'stray spacing around the name is normalized');
check(nameOf('About Acme Robotics. We build robots. At Google, we search.', 'acme') === 'Acme Robotics', 'a phrase inconsistent with the slug (Google) never wins');
check(nameOf('At Google, we search the world. Join Microsoft today.', 'acme') === null, 'no consistent phrase -> no name (never guesses)');
check(consistentWithSlug('Northrop Grumman', 'ngc') && !consistentWithSlug('Nvidia Corporation', 'ngc') && consistentWithSlug('Wellington Management', 'wellington'), 'consistency rule: initials(+1) or same letters / prefix');
check(nameOf('Elastic is a search company. Our team', 'elastic') === 'Elastic', '"X is a ..." form');
