// tests/description-structure.test.ts — a job description keeps the structure of the page (paragraphs, list items,
// headings) instead of one flat line. Pure functions and fixtures, no network, no database.
import { pass, fail } from './helpers.mjs';
import { htmlToStructuredText, looksLikeHtml } from '../src/description-text.ts';
import { extractPageFields } from '../src/retrieval-page-fields.ts';
import { providerApiFor } from '../src/retrieval-executors.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));

const html = '<p>Intro line.</p><h2>Responsibilities</h2><ul><li>Build things</li><li>Run &amp; fix things</li></ul><p>Closing<br/>second line</p>';
const text = htmlToStructuredText(html);
check(text === 'Intro line.\n\nResponsibilities\n\n- Build things\n- Run & fix things\n\nClosing\nsecond line', 'paragraphs, headings, bullets and breaks are kept as text');
check(htmlToStructuredText('&lt;p&gt;Escaped &amp; encoded&lt;/p&gt;&lt;ul&gt;&lt;li&gt;One&lt;/li&gt;&lt;/ul&gt;') === 'Escaped & encoded\n\n- One', 'entity-encoded HTML (JSON-LD, Greenhouse) is decoded before its structure is read');
check(!/<script|alert/.test(htmlToStructuredText('<p>Hi</p><script>alert(1)</script>')), 'script content never reaches the text');
check(looksLikeHtml('<p>x</p>') && looksLikeHtml('&lt;li&gt;x') && !looksLikeHtml('Plain text, 5 < 6 and a > b'), 'markup detection');

const page = `<html><head><title>Role - Job ID: 1 | Acme</title></head><body><nav>Skip to main content Home Teams</nav>
<div id="job-detail-body"><div class="section description"><h2>Description</h2><p>${'We build things. '.repeat(15)}</p></div>
<div class="section"><h2>Basic Qualifications</h2><p>- 7+ years<br/>- 5+ years</p></div></div><footer>Sign out Settings</footer></body></html>`;
const fields = extractPageFields(page);
check(!!fields.section && fields.section.startsWith('Description\n\nWe build things.') && fields.section.includes('Basic Qualifications') && !/Skip to main|Sign out/.test(fields.section),
  'a page section is extracted as structured text without the page chrome');
check(fields.descriptionSource !== 'json-ld' && fields.descriptionSource !== 'linkedin-markup', 'the guard-facing source is unchanged: a section is never presented to the guard as structured data');
check(extractPageFields('<html><body><div id="x">short</div></body></html>').section === null, 'no recognisable section, no section');

const wd = providerApiFor('https://argonne.wd1.myworkdayjobs.com/argonne_careers/job/Lemont-IL-USA/HPC-Systems-Administration-Specialist_423354');
check(wd?.apiUrl === 'https://argonne.wd1.myworkdayjobs.com/wday/cxs/argonne/argonne_careers/job/Lemont-IL-USA/HPC-Systems-Administration-Specialist_423354', 'Workday has a single-job provider endpoint');
const mapped = wd!.toPage({ jobPostingInfo: { title: 'HPC', jobReqId: '423354', jobDescription: '<p>One paragraph.</p><ul><li>Item</li></ul>', externalUrl: 'https://x/job' } }, 'argonne');
check(mapped.page.description === 'One paragraph.\n\n- Item' && mapped.page.identifier === '423354', 'the provider page carries the structured description and the requisition id');

const lever = providerApiFor('https://jobs.lever.co/acme/2b3276ae-877d-4bb6-a835-1566d0a0da7b');
const lv = lever!.toPage({ id: 'x', text: 'Eng', hostedUrl: 'https://jobs.lever.co/acme/x', description: '<div>About us.</div>', lists: [{ text: 'Responsibilities', content: '<li>Build</li><li>Run</li>' }, { text: 'Qualifications', content: '<li>5y</li>' }], additional: '<div>Equal opportunity.</div>' }, 'acme');
check(lv.page.description === 'About us.\n\nResponsibilities\n\n- Build\n- Run\n\nQualifications\n\n- 5y\n\nEqual opportunity.', 'a Lever opening keeps its responsibilities, qualifications and closing text');

// JobLeads: the JSON-LD carries only the summary; the page cards carry qualifications, responsibilities, skills, benefits.
const jobleads = `<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Senior Backend Engineer', identifier: { value: 'e1' }, hiringOrganization: { name: 'Acme' }, description: '<p>Acme is hiring a backend engineer.</p>' })}</script></head><body>
<div data-testid="job-card-summary"><h3>Job summary</h3><div><p>Acme is hiring a backend engineer.</p></div></div>
<div data-testid="job-card-qualifications"><h3>Qualifications</h3><ul><li>5+ years of Python</li><li>Distributed systems experience</li></ul></div>
<div data-testid="job-card-responsibilities"><h3>Responsibilities</h3><ul><li>Scale the platform</li></ul></div>
<div data-testid="job-card-date">Posted yesterday</div></body></html>`;
const jl = extractPageFields(jobleads);
check(!!jl.description && jl.description.includes('Qualifications\n\n- 5+ years of Python') && jl.description.includes('Responsibilities\n\n- Scale the platform') && !/Posted yesterday/.test(jl.description),
  'JobLeads: the page cards complete the JSON-LD summary without unrelated cards');
check(jl.descriptionSource === 'json-ld' && jl.identifier === 'e1' && jl.company === 'Acme', 'JobLeads: identity evidence still comes from the JSON-LD');
const jlSummaryOnly = extractPageFields(jobleads.replace(/<div data-testid="job-card-qualifications">[\s\S]*?<div data-testid="job-card-date">/, '<div data-testid="job-card-date">'));
check(jlSummaryOnly.description === 'Acme is hiring a backend engineer.', 'JobLeads: a page with only the summary keeps the JSON-LD description');

// Oracle HCM Candidate Experience (rendered DOM): only the job-description block is a section, never the page chrome or the company boilerplate blocks.
const hcm = (desc: string) => `<html><body><div class="job-details-wrapper"><div class="job-details__header">View More Jobs</div><h1>Software Engineer</h1><div>APPLY NOW</div>
<div class="job-details__section"><h2 class="job-details__description-header">JOB DESCRIPTION</h2><div class="job-details__description-content basic-formatter formatted-list" data-bind="html: pageData().job.description">${desc}</div></div>
<div class="job-details__section"><h2 class="job-details__description-header">ABOUT US</h2><div class="job-details__description-content basic-formatter">${'Company boilerplate. '.repeat(20)}</div></div>
<div class="job-details__similar-jobs">Similar Jobs Lead Engineer</div></div><footer>Legal and privacy</footer></body></html>`;
const hcmFields = extractPageFields(hcm(`<p>${'You will design and build services. '.repeat(10)}</p><ul><li>Java</li><li>Python</li></ul>`));
check(!!hcmFields.section && hcmFields.section.includes('You will design and build services.') && hcmFields.section.includes('- Java') && hcmFields.section.includes('- Python'), 'Oracle HCM: the job description block is extracted as structured text');
check(!!hcmFields.section && !/View More Jobs|APPLY NOW|Similar Jobs|Legal and privacy|ABOUT US|Company boilerplate/.test(hcmFields.section), 'Oracle HCM: navigation, apply chrome, similar jobs, footer and company boilerplate are excluded');
check(extractPageFields(hcm('<p>Too short to be a description.</p>')).section === null, 'Oracle HCM: a short matching container does not become a section');
