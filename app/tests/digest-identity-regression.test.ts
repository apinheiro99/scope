// tests/digest-identity-regression.test.ts — Taiga SCOPE Story #504 / Task #505 (Issue #503).
// Two REAL LinkedIn job-alert digests (2026-10-08 and 2026-10-09, text as the mail API returns it, tracking query strings
// shortened) whose links SCOPE's old parser stored with the e-mail SUBJECT (the first card's title and company). The current
// parser reads each job's own block. These fixtures are the regression guard: if the subject ever leaks onto another card
// again, MISMATCH would fire for new postings and this test fails first.
import { pass, fail } from './helpers.mjs';
import { parseViewJobBlocks, stripSalaryTail } from '../src/extraction-adapters/digest-blocks.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const view = (id: string) => `View job: https://www.linkedin.com/comm/jobs/view/${id}/?trackingId=x&refId=y&trk=eml-email_job_alert_digest_01`;
const SEP = '\n\n---------------------------------------------------------\n\n';

// Subject: "VP, Financial Consultant- Fremont, CA at Charles Schwab: up to $120K/year" (2026-10-09 19:30 UTC)
const SCHWAB = [
  'Your job alert for advisor in United States\nNew jobs match your preferences.\nManage alerts: https://www.linkedin.com/comm/jobs/alerts?lipi=x\n\nVP, Financial Consultant- Fremont, CA\nCharles Schwab\nFremont, CA\n\nThis company is actively hiring\n' + view('4427359817'),
  'Financial Advisor - PNC Wealth Management\nPNC\nSan Diego, CA\n\nThis company is actively hiring\n' + view('4477401134'),
  'Advisor - Houston\nSantander US\nHouston, TX\n' + view('4474805875'),
  'Private Wealth Management Wealth Advisor\nRegions Bank\nAtlanta, GA\n\nThis company is actively hiring\n' + view('4448638025'),
  'Advisor, Offshore\nMunich Re Automation Solutions\nHouston, TX\n\nThis company is actively hiring\n' + view('4476208668'),
  'Financial Advisor - PNC Wealth Management\nPNC\nBoca Raton, FL\n\nThis company is actively hiring\n' + view('4466487750'),
].join(SEP) + SEP + 'See all jobs on LinkedIn: https://www.linkedin.com/comm/jobs/search-results/?keywords=advisor';

// Subject: "Senior Data Engineer (Remote) at Stryker" (2026-10-08 19:30 UTC)
const STRYKER = [
  'Your job alert for senior data engineer in United States\nSenior Data Engineer (Remote)\nStryker\nUnited States\n\nThis company is actively hiring\n' + view('4475702528'),
  'Senior Software Engineer, Data Platform\nLadders\nUnited States\n' + view('4475784752'),
  'Senior Data Engineer (Remote)\nStryker\nTempe, AZ\n\nThis company is actively hiring\n' + view('4475706427'),
  'Senior Data Engineer\nTalentHop\nUnited States\n' + view('4475784716'),
  'Senior Data/AI Engineering\nAT&T\nAtlanta, GA\n\nThis company is actively hiring\n' + view('4474465851'),
  'Staff Data Engineer\nRocket\nLos Angeles, CA\n' + view('4456955093'),
].join(SEP);

const byId = (body: string) => {
  const out = new Map<string, { title: string; company: string; location: string }>();
  for (const [url, b] of parseViewJobBlocks(body)) out.set(url.match(/view\/(\d+)/)![1], { title: b.title, company: b.company, location: b.location });
  return out;
};

const s = byId(SCHWAB);
check(s.size === 6, 'the Schwab digest yields one block per card');
check(s.get('4448638025')?.company === 'Regions Bank' && s.get('4448638025')?.title === 'Private Wealth Management Wealth Advisor', 'job 4448638025 is Regions Bank / Private Wealth Management Wealth Advisor (not Charles Schwab)');
check([...s.entries()].filter(([id, b]) => id !== '4427359817' && /charles schwab/i.test(b.company)).length === 0, 'the subject company never lands on another card');
check([...s.values()].every((b) => !/\$\d|up to/i.test(b.company)), 'no salary text is stored as a company');

const t = byId(STRYKER);
check(t.size === 6, 'the Stryker digest yields one block per card');
check(t.get('4474465851')?.company === 'AT&T' && t.get('4474465851')?.title === 'Senior Data/AI Engineering', 'job 4474465851 is AT&T / Senior Data/AI Engineering (not Stryker)');
check(t.get('4475784752')?.company === 'Ladders' && t.get('4456955093')?.company === 'Rocket', 'the cards around it keep their own company');
check(new Set([...t.values()].map((b) => `${b.title}|${b.company}`)).size === 5, 'two Stryker cards with different job ids stay two real cards, every other card is distinct');

check(stripSalaryTail('Charles Schwab: up to $120K/year') === 'Charles Schwab' && stripSalaryTail('Ladders: up to $286K/year') === 'Ladders', 'a salary tail on a subject-derived company is stripped');
