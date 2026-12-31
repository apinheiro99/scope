// tests/posting-identity-guard.test.ts — Taiga SCOPE Story #448 / Task #458, Atlas ADR-0059. Pure unit test: no database,
// no network. Every false-success class of the retrieval benchmark (Story #398) must be rejected; correct content verified.
import { readFileSync } from 'node:fs';
import { pass, fail } from './helpers.mjs';
import { extractPageFields } from '../src/retrieval-page-fields.ts';
import { retrievalIdKey, storedTitleUsable, verifyRetrievedContent, type RetrievalResult, type RetrievedPageFields, type StoredPostingFacts } from '../src/posting-identity-guard.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const LONG = 'x'.repeat(400);

const page = (over: Partial<RetrievedPageFields> = {}): RetrievedPageFields => ({
  structured: true, titles: [], text: '', textLength: 3000, descriptionLength: 1200, descriptionSource: 'json-ld', ...over,
});
const result = (over: Partial<RetrievalResult> & { page: RetrievedPageFields | null }): RetrievalResult => ({
  retrievalUrl: 'https://www.linkedin.com/jobs/view/4450823282', finalUrl: 'https://www.linkedin.com/jobs/view/4450823282', httpStatus: 200, ...over,
});
const li = (over: Partial<StoredPostingFacts> = {}): StoredPostingFacts => ({
  url: 'https://www.linkedin.com/comm/jobs/view/4450823282?trk=eml', title: 'Senior Back-End Developer', company: 'Rumble', ...over,
});

try {
  console.log('\nRetrieval id keys');
  check(retrievalIdKey('https://www.linkedin.com/comm/jobs/view/4450823282?trk=x') === retrievalIdKey('https://www.linkedin.com/jobs/view/4450823282'), 'LinkedIn: the stored comm/ form and the public retrieval form carry one id');
  check(retrievalIdKey('https://www.jobleads.com/us/job/senior-backend-engineer--san-jose--e71f798cbb465044416b53b27821a414d') === 'jobleads:e71f798cbb465044416b53b27821a414d', 'JobLeads: the id at the end of a slugged URL');
  check(retrievalIdKey('https://careers.example.com/jobs?gh_jid=5123456')?.endsWith(':5123456') === true && retrievalIdKey('https://example.com/jobs/senior-engineer') === null, 'gh_jid is an id; a URL that proves no job has none');
  check(storedTitleUsable('Senior Engineer') && !storedTitleUsable('source: JobLeads') && !storedTitleUsable('  ') && !storedTitleUsable(null) && !storedTitleUsable('Untitled'), 'a stored title that names nothing is unusable');

  console.log('\nVerified');
  const ok = verifyRetrievedContent(li(), result({ page: page({ titles: ['Senior Back-End Developer'], company: 'Rumble', descriptionSource: 'linkedin-markup' }) }));
  check(ok.outcome === 'verified' && ok.accepted && ok.evidence.idProof, 'LinkedIn: id proof, title match and company => verified (retrieval URL differs from the stored URL)', ok);
  const jl = verifyRetrievedContent(
    { url: 'https://www.jobleads.com/us/job/senior-backend-engineer--san-jose--e71f798cbb465044416b53b27821a414d', title: 'Senior Backend Engineer', company: 'Acme Corp' },
    { retrievalUrl: 'https://www.jobleads.com/us/job/senior-backend-engineer--san-jose--e71f798cbb465044416b53b27821a414d', finalUrl: null, httpStatus: 200,
      page: page({ identifier: 'e71f798cbb465044416b53b27821a414d', titles: ['Senior Backend Engineer'], company: 'Acme Corp' }) });
  check(jl.outcome === 'verified', 'JobLeads: JSON-LD identifier equal to the stored id + title match => verified', jl);
  // Issue #658 (#5191 shape): the e-mail row stored a location list label, the id-proven JobLeads page names the real title.
  const jlUrl = 'https://www.jobleads.com/us/job/fs-technology-consulting-manager--new-york--ee0a0e97508ee39df765961dd6bbe509f';
  const jlPage = (over: Partial<RetrievedPageFields> = {}) => page({ identifier: 'ee0a0e97508ee39df765961dd6bbe509f', titles: ['Financial Services Technology Consulting - Manager'], company: 'Ernst & Young', ...over });
  const jlGuard = (title: string, company: string, p: RetrievedPageFields, retrievalUrl = jlUrl) =>
    verifyRetrievedContent({ url: jlUrl, title, company }, { retrievalUrl, finalUrl: null, httpStatus: 200, page: p });
  const label = jlGuard('Manager, New York, NY', 'Ernst & Young', jlPage());
  check(label.outcome === 'verified' && label.evidence.idProof && label.evidence.reasons.includes('title_list_label'), '#658: JobLeads id proof + a location list label stored => verified (the stored title is not rewritten here)', label);
  check(jlGuard('Senior Data Engineer', 'Ernst & Young', jlPage()).outcome === 'mismatch', '#658: an unrelated stored title (not a list label) still fails closed even with the JobLeads id proof');
  check(jlGuard('Manager, New York, NY', 'Globex Holdings', jlPage()).outcome !== 'verified', '#658: a list label does not bypass the company check');
  check(jlGuard('Manager, New York, NY', 'Ernst & Young', jlPage({ identifier: '00000000000000000000000000000000' })).outcome !== 'verified', '#658: without the id proof the list label is not forgiven');
  check(jlGuard('Manager, New York, NY', 'Ernst & Young', jlPage({ structured: false })).outcome !== 'verified', '#658: an unstructured page never forgives the title');
  const other = verifyRetrievedContent(
    { url: 'https://www.linkedin.com/comm/jobs/view/4450823282?trk=eml', title: 'Manager, New York, NY', company: 'Rumble' },
    result({ page: page({ titles: ['Pastry Chef'], company: 'Rumble', descriptionSource: 'linkedin-markup' }) }));
  check(other.outcome !== 'verified', '#658: the list-label allowance is JobLeads-only (LinkedIn keeps the strict guard)', other);
  const company = verifyRetrievedContent(
    { url: 'https://boards.example.com/careers/senior-engineer', title: 'Senior Platform Engineer', company: 'Globex' },
    { retrievalUrl: 'https://boards.example.com/careers/senior-engineer', finalUrl: 'https://boards.example.com/careers/senior-engineer', httpStatus: 200,
      page: page({ structured: false, descriptionSource: 'body-text', titles: ['Senior Platform Engineer - Globex Careers'], text: LONG }) });
  check(company.outcome === 'verified', 'a company page without any id verifies on title match + company + body text', company);

  console.log('\nA stored company that is the board slug is not compared');
  const wdUrl = 'https://jci.wd5.myworkdayjobs.com/jci/job/Burlington-Massachusetts/Solutions-Engineer_WD30287';
  const slugProbable = verifyRetrievedContent(
    { url: wdUrl, title: 'Solutions Engineer', company: 'jci' },
    { retrievalUrl: wdUrl, finalUrl: wdUrl, httpStatus: 200, page: page({ titles: ['Solutions Engineer II'], company: 'Johnson Controls' }) });
  check(slugProbable.outcome !== 'mismatch' && slugProbable.evidence.companyMatch === null, 'a Workday tenant slug as the stored company is no contradiction (the title still decides)', slugProbable);
  const slugMatch = verifyRetrievedContent(
    { url: wdUrl, title: 'Solutions Engineer', company: 'jci' },
    { retrievalUrl: wdUrl, finalUrl: wdUrl, httpStatus: 200, page: page({ titles: ['Solutions Engineer'], company: 'Johnson Controls' }) });
  check(slugMatch.outcome === 'verified', 'with a slug company, id proof plus a clear title match verifies', slugMatch);
  const realCompany = verifyRetrievedContent(
    { url: 'https://www.gladly.ai/careers/?gh_jid=8174197', title: 'AI Deployment Engineer', company: 'sagansystems' },
    { retrievalUrl: 'https://www.gladly.ai/careers/?gh_jid=8174197', finalUrl: 'https://www.gladly.ai/careers/?gh_jid=8174197', httpStatus: 200, page: page({ titles: ['AI Deployment Engineer II'], company: 'Gladly' }) });
  check(realCompany.outcome !== 'verified' && realCompany.evidence.companyMatch === false, 'a company that is not part of the host is still compared: no verification on the title alone (real alarm kept)', realCompany);

  console.log('\nA rendered not-found page is handled like HTTP 404');
  const nf = verifyRetrievedContent(
    { url: wdUrl, title: 'Solutions Engineer', company: 'jci' },
    { retrievalUrl: wdUrl, finalUrl: wdUrl, httpStatus: 200, page: page({ structured: false, descriptionSource: 'body-text', titles: ['Careers'], text: "Careers\n\nSkip to main content\n\nThe page you are looking for doesn't exist", textLength: 80, descriptionLength: 0 }) });
  check(nf.outcome === 'unavailable' && nf.evidence.reasons.includes('http_404'), 'a Workday "page doesn\'t exist" shell is the same statement as HTTP 404 (needs the confirmed-404 path, never a delete by itself)', nf);

  console.log('\nFalse-success classes are rejected');
  const wrong = verifyRetrievedContent(li(), result({ page: page({ titles: ['Senior Software Engineer'], company: 'MTN Global', descriptionSource: 'linkedin-markup' }) }));
  check(wrong.outcome === 'mismatch' && !wrong.accepted && wrong.evidence.idProof, 'wrong job (Issue #432): the requested id is on the page, the title and company contradict => mismatch, never verified', wrong);
  // Real guest HTML captured 2026-10-14 for LinkedIn job 4475784752 (alert stored it as Stryker / Senior Data Engineer).
  const ladders = extractPageFields(readFileSync(new URL('./fixtures/linkedin-guest-job-ladders.html', import.meta.url), 'utf8'));
  const liId = 'https://www.linkedin.com/jobs/view/4475784752';
  const misrouted = verifyRetrievedContent({ url: 'https://www.linkedin.com/comm/jobs/view/4475784752', title: 'Senior Data Engineer (Remote)', company: 'Stryker' },
    { retrievalUrl: liId, finalUrl: liId, httpStatus: 200, page: ladders });
  check(ladders.company === 'Ladders' && misrouted.outcome === 'mismatch' && misrouted.evidence.reasons.includes('company_contradicts'),
    'real LinkedIn card naming another company with a token-overlapping title => company_contradicts, never company_not_found', misrouted);
  const noCompany = verifyRetrievedContent({ url: 'https://www.linkedin.com/comm/jobs/view/4475784752', title: 'Senior Data Engineer (Remote)', company: 'Stryker' },
    { retrievalUrl: liId, finalUrl: liId, httpStatus: 200, page: { ...ladders, company: null } });
  check(noCompany.outcome === 'unverifiable', 'a card that exposes no company is still only unverifiable (guard not relaxed, not tightened)', noCompany);
  const sameCompanyOtherRole = verifyRetrievedContent(li({ title: 'Market Data Engineer', company: 'Citadel Securities' }),
    result({ page: page({ titles: ['Senior Options Software Engineer'], company: 'Citadel Securities', descriptionSource: 'linkedin-markup' }) }));
  check(sameCompanyOtherRole.outcome === 'mismatch', 'the same company with another role is a mismatch, a company match does not rescue a title contradiction', sameCompanyOtherRole);
  const jpmc = (text: string) => verifyRetrievedContent({ url: 'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210012345', title: 'Software Engineer II', company: 'JPMorgan Chase' },
    { retrievalUrl: 'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210012345', finalUrl: 'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210012345', httpStatus: 200,
      page: page({ structured: false, titles: ['Careers'], text, textLength: text.length, descriptionLength: 0, descriptionSource: 'body-text' }) });
  const jpmcGone = jpmc('Careers\n\nThis job is no longer available\n\nSearch for other jobs');
  check(jpmcGone.outcome === 'listing_or_expired' && jpmcGone.evidence.reasons[0] === 'expired_text_explicit', 'JPMC rendered "This job is no longer available" => expired_text_explicit (strong signal)', jpmcGone);
  check(jpmc('Careers\n\nThe position has been filled').evidence.reasons[0] === 'expired_text', 'a looser closed phrase stays the weaker expired_text');
  check(jpmc('Please log in. This job is no longer available').outcome !== 'verified', 'sanity: never verified');
  const expired = verifyRetrievedContent(li(), result({ finalUrl: 'https://www.linkedin.com/jobs/search?trk=expired_jd_redirect&keywords=x', page: page({ structured: false, titles: ['Jobs'], descriptionLength: 0, descriptionSource: null, textLength: 900 }) }));
  check(expired.outcome === 'listing_or_expired', 'expired redirect with HTTP 200 => listing_or_expired, never verified', expired);
  const listing = verifyRetrievedContent(
    { url: 'https://careers.example.com/jobs?gh_jid=5123456', title: 'Staff Data Engineer', company: 'Initech' },
    { retrievalUrl: 'https://careers.example.com/jobs?gh_jid=5123456', finalUrl: 'https://careers.example.com/jobs', httpStatus: 200,
      page: page({ structured: false, descriptionSource: 'body-text', titles: ['Open positions at Initech'], text: `Browse all roles. ${LONG}`, textLength: 2500, descriptionLength: 900 }) });
  check(listing.outcome === 'listing_or_expired', 'a gh_jid landing on a listing => listing_or_expired', listing);
  const otherId = verifyRetrievedContent(li(), result({ finalUrl: 'https://www.linkedin.com/jobs/view/4450000001', page: page({ titles: ['Senior Back-End Developer'], company: 'Rumble', descriptionSource: 'linkedin-markup' }) }));
  check(otherId.outcome === 'mismatch', 'a job page whose id is another id => mismatch even when the title looks right', otherId);
  const placeholder = verifyRetrievedContent(
    { url: 'https://www.jobleads.com/us/job/x--e71f798cbb465044416b53b27821a414d', title: 'source: JobLeads', company: 'Acme' },
    { retrievalUrl: 'https://www.jobleads.com/us/job/x--e71f798cbb465044416b53b27821a414d', finalUrl: null, httpStatus: 200, page: page({ identifier: 'e71f798cbb465044416b53b27821a414d', titles: ['Senior Engineer'], company: 'Acme' }) });
  check(placeholder.outcome === 'unverifiable' && placeholder.evidence.reasons[0] === 'stored_title_unusable', 'empty/placeholder stored title => unverifiable (nothing to confirm or contradict)', placeholder);
  const probable = verifyRetrievedContent(li({ title: 'Senior Python Back-End Developer' }), result({ page: page({ titles: ['Back-End Developer Payments'], company: 'Rumble', descriptionSource: 'linkedin-markup' }) }));
  check(probable.outcome === 'unverifiable' && !probable.accepted, 'a probable title is never verified, even with the id proof', probable);
  const thin = verifyRetrievedContent(li(), result({ page: page({ titles: ['Senior Back-End Developer'], company: 'Rumble', descriptionLength: 50, descriptionSource: 'linkedin-markup' }) }));
  check(thin.outcome === 'unverifiable', 'a description under 200 characters is not enough', thin);
  const ghEcho = verifyRetrievedContent(
    { url: 'https://careers.example.com/jobs?gh_jid=5123456', title: 'Staff Data Engineer', company: 'Initech' },
    { retrievalUrl: 'https://careers.example.com/jobs?gh_jid=5123456', finalUrl: 'https://careers.example.com/jobs/staff-data-engineer', httpStatus: 200,
      page: page({ structured: false, descriptionSource: 'body-text', titles: ['Staff Data Engineer | Initech'], company: 'Initech', text: LONG, textLength: 3000, descriptionLength: 900 }) });
  check(ghEcho.outcome === 'unverifiable' && ghEcho.evidence.reasons[0] === 'id_not_echoed', 'an id-bearing URL whose id is not echoed stays unverifiable even with a title match', ghEcho);

  console.log('\nIssue #863: a generic careers shell is not a strong company mismatch');
  const shellUrl = 'https://careers.example.com/jobs?gh_jid=5123456';
  const shellFacts = { url: shellUrl, title: 'Staff Data Engineer', company: 'Initech' };
  const shell = (over: Partial<RetrievedPageFields>) => verifyRetrievedContent(shellFacts,
    { retrievalUrl: shellUrl, finalUrl: shellUrl, httpStatus: 200, page: page({ descriptionSource: 'body-text', titles: ['Staff Engineer | Globex careers'], company: 'Globex', text: LONG, textLength: 3000, descriptionLength: 900, ...over }) });
  const shellBody = shell({ structured: false });
  check(shellBody.outcome === 'listing_or_expired' && shellBody.evidence.reasons.includes('no_job_page') && !shellBody.evidence.reasons.includes('company_contradicts'),
    'unstructured body-text naming another company, same id key => no_job_page, never company_contradicts', shellBody);
  const realBody = shell({ structured: true });
  check(realBody.outcome === 'mismatch' && realBody.evidence.reasons.includes('company_contradicts'), 'the same page as a structured job page still => mismatch/company_contradicts', realBody);
  const shellTitle = shell({ structured: false, titles: ['Open roles at Globex'], company: 'Initech' });
  check(shellTitle.outcome !== 'mismatch', 'an unstructured title contradiction stays weaker (no_job_page), unchanged', shellTitle);
  const shellMatch = shell({ structured: false, titles: ['Staff Data Engineer | Initech'], company: 'Initech' });
  check(shellMatch.outcome === 'verified', 'a legitimate unstructured title+company match with id proof is untouched', shellMatch);

  console.log('\nRetrieval statuses say nothing about the job');
  const r429 = verifyRetrievedContent(li(), result({ httpStatus: 429, page: null }));
  check(r429.outcome === 'rate_limited' && !r429.accepted, '429 => rate_limited, never "job gone"', r429);
  const login = verifyRetrievedContent(li(), result({ finalUrl: 'https://www.linkedin.com/uas/login?session_redirect=x', page: page({ structured: false, titles: ['Sign in | LinkedIn'], descriptionLength: 0, descriptionSource: null, textLength: 100 }) }));
  check(login.outcome === 'blocked', 'login wall => blocked', login);
  const challenge = verifyRetrievedContent(li(), result({ httpStatus: 403, challenged: true, page: page({ structured: false, titles: ['Just a moment...'], descriptionLength: 0, descriptionSource: null, textLength: 16 }) }));
  check(challenge.outcome === 'blocked', 'challenge page => blocked', challenge);
  const gate = verifyRetrievedContent(li(), result({ finalUrl: 'https://example-jobs.test/redirect/job-captcha', page: page({ structured: false, titles: ['Captcha Verification'], descriptionLength: 0, descriptionSource: null, textLength: 115 }) }));
  check(gate.outcome === 'blocked', 'a captcha gate on the way => blocked', gate);
  const gone = verifyRetrievedContent(li(), result({ httpStatus: 404, page: page({ structured: false, titles: ['Page not found'], descriptionLength: 0, descriptionSource: null, textLength: 50 }) }));
  check(gone.outcome === 'unavailable', '404 => unavailable', gone);
  const failed = verifyRetrievedContent(li(), result({ httpStatus: null, failed: true, page: null }));
  check(failed.outcome === 'unavailable', 'a failed request => unavailable', failed);

  console.log('\nPurity');
  const stored = li();
  const before = JSON.stringify(stored);
  verifyRetrievedContent(stored, result({ page: page({ titles: ['Senior Back-End Developer'], company: 'Rumble' }) }));
  check(JSON.stringify(stored) === before, 'the guard does not mutate the stored posting facts');
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
