// Explore's "Roles to find" come from the job titles of the active resume, short enough to match posting titles.
import { pass, fail } from '../helpers.mjs';
import { roleKeywords } from '../../src/resume-match/role.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const resume = [
  '# Jane Doe',
  '**GENERATIVE AI INFRASTRUCTURE & PLATFORM ENGINEER**',
  '### Senior Software Engineer / Engineering Instructor',
  '### Billing Systems & Automation Engineer (Finance Lead)',
  '#### Release Engineering & Developer Experience',
  '**Software Engineer**',
  'I was an engineer at Acme.',
].join('\n');

check(roleKeywords(resume).join() === 'AI Infrastructure Engineer,Platform Engineer,Software Engineer,Billing Systems Engineer,Automation Engineer',
  'role titles, levels and repeats dropped, prose ignored; "A & B Engineer" gives both engineers, short acronyms stay upper case');
check(roleKeywords('### Engineering & Developer Experience').length === 0, 'a noun that does not close the line is not shared');
check(roleKeywords('# Jane').length === 0, 'a resume without titles gives none');
