// tests/liveness-and-egress-guard.test.mjs — liveness-core.mjs's pattern-based
// classifier, liveness-api.mjs's zero-token ATS API rung (Greenhouse/Lever/
// Workday/Ashby, SSRF-guarded URL resolution), liveness-browser.mjs's headed-
// fallback + iframe-aware + SSRF-guarded browser rung, and src/postings/archive.ts's
// egress guard (#1956, wired from the same liveness-browser.mjs guard).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { join } from 'path';
import { pathToFileURL } from 'url';
import { pass, fail, ROOT } from './helpers.mjs';

// ── 3. LIVENESS CLASSIFICATION ──────────────────────────────────

console.log('\n3. Liveness classification');

try {
  const { classifyLiveness } = await import(pathToFileURL(join(ROOT, 'src/liveness/core.mjs')).href);

  const expiredChromeApply = classifyLiveness({
    finalUrl: 'https://example.com/jobs/closed-role',
    bodyText: 'Company Careers\nApply\nThe job you are looking for is no longer open.',
    applyControls: [],
  });
  if (expiredChromeApply.result === 'expired') {
    pass('Expired pages are not revived by nav/footer "Apply" text');
  } else {
    fail(`Expired page misclassified as ${expiredChromeApply.result}`);
  }

  const activeWorkdayPage = classifyLiveness({
    finalUrl: 'https://example.workday.com/job/123',
    bodyText: [
      '663 JOBS FOUND',
      'Senior AI Engineer',
      'Join our applied AI team to ship production systems, partner with customers, and own delivery across evaluation, deployment, and reliability.',
    ].join('\n'),
    applyControls: ['Apply for this Job'],
  });
  if (activeWorkdayPage.result === 'active') {
    pass('Visible apply controls still keep real job pages active');
  } else {
    fail(`Active job page misclassified as ${activeWorkdayPage.result}`);
  }

  const closedMycareersfuture = classifyLiveness({
    finalUrl: 'https://www.mycareersfuture.gov.sg/job/engineering/senior-staff-embedded-software-engineer',
    bodyText: [
      'Senior Staff Embedded Software Engineer',
      'MaxLinear Asia Singapore Private Limited',
      '9 applications    Posted 27 Oct 2025    Closed on 26 Nov 2025',
      'Applications have closed for this job',
      'Log in to Apply',
      "You'll need to log in with Singpass to verify your identity.",
      'Roles & Responsibilities: design, develop and maintain embedded firmware for broadband communications ICs.',
    ].join('\n'),
    applyControls: ['Log in to Apply'],
  });
  if (closedMycareersfuture.result === 'expired') {
    pass('Closed postings with "Applications have closed" banner are detected');
  } else {
    fail(`Closed mycareersfuture posting misclassified as ${closedMycareersfuture.result}`);
  }

  // Welcome to the Jungle renders its closure banner with a typographic
  // apostrophe (U+2019), not the ASCII one the pattern was spelled with, so the
  // banner never matched and a closed posting came back "uncertain".
  const closedWttjTypographicApostrophe = classifyLiveness({
    status: 200,
    finalUrl: 'https://www.welcometothejungle.com/fr/companies/acme/jobs/graphiste_paris',
    bodyText: [
      'Cette offre n’est plus disponible.',
      'ACME',
      'Graphiste & Motion Designer',
      'CDI    Paris    Télétravail fréquent',
      'Descriptif du poste : conception d’identités visuelles et d’animations pour les campagnes de la marque.',
      'Profil recherché : 3 ans d’expérience minimum, maîtrise de la suite Adobe et d’After Effects.',
    ].join('\n'),
    applyControls: [],
  });
  if (closedWttjTypographicApostrophe.result === 'expired') {
    pass('Closure banners written with a typographic apostrophe are detected');
  } else {
    fail(`WTTJ closed posting misclassified as ${closedWttjTypographicApostrophe.result}`);
  }

  // Same normalization, accent side: the pattern is spelled "pourvu" but the
  // page says "pourvue"/"déjà" with diacritics.
  const closedAccentedBanner = classifyLiveness({
    status: 200,
    finalUrl: 'https://example.fr/offres/directeur-artistique',
    bodyText: [
      'Offre déjà pourvue',
      'Directeur artistique',
      'Cette annonce est conservée à titre d’archive.',
      'Missions : direction de création, suivi de production, relation client sur les campagnes annuelles.',
    ].join('\n'),
    applyControls: [],
  });
  if (closedAccentedBanner.result === 'expired') {
    pass('Accented French closure banners are detected');
  } else {
    fail(`Accented French banner misclassified as ${closedAccentedBanner.result}`);
  }

  const cloudflareChallenge = classifyLiveness({
    status: 403,
    finalUrl: 'https://www.pracuj.pl/praca/sap-consultant,oferta,1004870954',
    bodyText: 'www.pracuj.pl\nJust a moment...\nPerforming security verification\nThis website uses a security service to protect against malicious bots.\nRay ID: a06489bab8bc4cd7\nPerformance and Security by Cloudflare',
    applyControls: [],
  });
  if (cloudflareChallenge.result === 'uncertain' && cloudflareChallenge.code === 'bot_challenge') {
    pass('Cloudflare anti-bot challenge pages are uncertain, not expired');
  } else {
    fail(`Cloudflare challenge misclassified as ${cloudflareChallenge.result} (${cloudflareChallenge.code})`);
  }

  const blocked403 = classifyLiveness({
    status: 403,
    finalUrl: 'https://www.pracuj.pl/praca/sap-consultant,oferta,1004870954',
    bodyText: 'Access denied',
    applyControls: [],
  });
  if (blocked403.result === 'uncertain' && blocked403.code === 'access_blocked') {
    pass('HTTP 403 is treated as access-blocked (uncertain), not expired');
  } else {
    fail(`HTTP 403 misclassified as ${blocked403.result} (${blocked403.code})`);
  }

  const activePolishPosting = classifyLiveness({
    status: 200,
    finalUrl: 'https://www.pracuj.pl/praca/administrator-sap-utilities-warszawa,oferta,1004870954',
    bodyText: 'Administrator SAP Utilities. Connectis_. Siedziba firmy: Chmielna 71, Warszawa. '.repeat(6),
    applyControls: ['Aplikuj Aplikuj na ogłoszenie'],
  });
  if (activePolishPosting.result === 'active') {
    pass('Polish "Aplikuj" apply control marks a loaded posting active');
  } else {
    fail(`Polish apply control not recognized: ${activePolishPosting.result} (${activePolishPosting.code})`);
  }

  const redirectedOffPosting = classifyLiveness({
    status: 200,
    requestedUrl: 'https://jobs.careers.microsoft.com/professionals/us/en/job/1399802/Intune-Support-Engineer',
    finalUrl: 'https://apply.careers.microsoft.com/careers?start=0&sort_by=timestamp',
    bodyText: 'Search jobs. Partner Marketing Manager. Software Engineer II. Browse all open positions at Microsoft. '.repeat(6),
    applyControls: ['Apply now', 'Apply now', 'Apply now'],
  });
  if (redirectedOffPosting.result === 'uncertain' && redirectedOffPosting.code === 'redirected_off_posting') {
    pass('Dead permalink 301 to a generic listing is uncertain, not revived by other jobs\' Apply buttons');
  } else {
    fail(`Off-posting redirect misclassified as ${redirectedOffPosting.result} (${redirectedOffPosting.code})`);
  }

  const redirectKeepingJobId = classifyLiveness({
    status: 200,
    requestedUrl: 'https://boards.greenhouse.io/acme/jobs/4567890',
    finalUrl: 'https://job-boards.greenhouse.io/acme/jobs/4567890',
    bodyText: 'Senior AI Engineer. Own delivery across evaluation, deployment, and reliability at Acme. '.repeat(6),
    applyControls: ['Apply for this Job'],
  });
  if (redirectKeepingJobId.result === 'active') {
    pass('Redirect that keeps the job id (board migration) still classifies active');
  } else {
    fail(`Same-job redirect misclassified as ${redirectKeepingJobId.result} (${redirectKeepingJobId.code})`);
  }

  // Liveness API rung (liveness-api.mjs) — the zero-token ATS first rung. We test the
  // pure URL→API resolution + SSRF guard; the network fetch is conservative by
  // construction (only 404/410→expired, 200→active, else null→Playwright fallback).
  const { resolveAtsApi, classifyAshbyBoard, checkLivenessViaApi } = await import(pathToFileURL(join(ROOT, 'src/liveness/api.mjs')).href);
  const ghApi = resolveAtsApi('https://boards.greenhouse.io/acme/jobs/4567890');
  if (ghApi?.ats === 'greenhouse' && ghApi.apiUrl === 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/4567890') {
    pass('resolveAtsApi maps a Greenhouse posting to its per-job API URL');
  } else {
    fail(`Greenhouse API URL wrong: ${JSON.stringify(ghApi)}`);
  }
  const lvApi = resolveAtsApi('https://jobs.lever.co/acme/abc-123-def');
  if (lvApi?.ats === 'lever' && lvApi.apiUrl === 'https://api.lever.co/v0/postings/acme/abc-123-def') {
    pass('resolveAtsApi maps a Lever posting to its per-job API URL');
  } else {
    fail(`Lever API URL wrong: ${JSON.stringify(lvApi)}`);
  }
  const lvEuApi = resolveAtsApi('https://jobs.eu.lever.co/acme-eu/abc-123-def');
  if (lvEuApi?.ats === 'lever' && lvEuApi.apiUrl === 'https://api.eu.lever.co/v0/postings/acme-eu/abc-123-def') {
    pass('resolveAtsApi maps an EU Lever posting to api.eu.lever.co');
  } else {
    fail(`Lever EU API URL wrong: ${JSON.stringify(lvEuApi)}`);
  }
  if (resolveAtsApi('https://example.com/jobs/123') === null) {
    pass('resolveAtsApi returns null for non-ATS URLs (→ Playwright fallback)');
  } else {
    fail('resolveAtsApi should return null for an unknown host');
  }
  if (resolveAtsApi('https://boards.greenhouse.io/acme/jobs/not-a-number') === null
      && resolveAtsApi('http://boards.greenhouse.io/acme/jobs/123') === null) {
    pass('resolveAtsApi rejects non-numeric Greenhouse ids and non-https (SSRF guard)');
  } else {
    fail('resolveAtsApi guard failed (bad id or http accepted)');
  }
  // Workday: per-job CXS endpoint. Job path is genuinely multi-segment (a location
  // slug + a title slug), which is why resolveAtsApi's SSRF guard uses isSafeValue
  // (component-by-component) instead of the single-segment SAFE_SEGMENT check.
  const wdApi = resolveAtsApi('https://acme.wd1.myworkdayjobs.com/en-US/External/job/Toronto-ON-CAN/Agentic-AI-Engineer_R260010125');
  if (wdApi?.ats === 'workday'
      && wdApi.apiUrl === 'https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/External/job/Toronto-ON-CAN/Agentic-AI-Engineer_R260010125'
      && wdApi.parts?.jobPath === 'Toronto-ON-CAN/Agentic-AI-Engineer_R260010125') {
    pass('resolveAtsApi maps a Workday posting (with locale prefix) to its per-job CXS API URL');
  } else {
    fail(`Workday API URL wrong: ${JSON.stringify(wdApi)}`);
  }
  // Same tenant, no locale prefix in the URL.
  const wdApiNoLocale = resolveAtsApi('https://acme.wd5.myworkdayjobs.com/External/job/Toronto-ON-CAN/Agentic-AI-Engineer_R260010125');
  if (wdApiNoLocale?.ats === 'workday'
      && wdApiNoLocale.apiUrl === 'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/External/job/Toronto-ON-CAN/Agentic-AI-Engineer_R260010125') {
    pass('resolveAtsApi maps a Workday posting without a locale prefix');
  } else {
    fail(`Workday (no locale) API URL wrong: ${JSON.stringify(wdApiNoLocale)}`);
  }
  // Directory traversal embedded inside one segment (not a bare ".." dot-segment,
  // which the URL parser itself would normalize away before we ever see it) must
  // still be rejected by isSafeValue's per-segment "..": ownership check.
  if (resolveAtsApi('https://acme.wd1.myworkdayjobs.com/External/job/Toronto-ON-CAN/Role..R1') === null) {
    pass('resolveAtsApi rejects ".." embedded in a Workday jobPath segment (SSRF guard)');
  } else {
    fail('resolveAtsApi should reject ".." embedded in a Workday jobPath segment');
  }
  if (resolveAtsApi('https://acme.notworkdayjobs.com/External/job/Toronto-ON-CAN/Role_R1') === null) {
    pass('resolveAtsApi returns null for a myworkdayjobs.com lookalike host');
  } else {
    fail('resolveAtsApi should not match a lookalike Workday host');
  }

  // Ashby: org-level board endpoint. Ashby pages are JS-rendered, so the browser/
  // static rung sees only nav/footer and false-reports live postings as expired —
  // the API rung must resolve the org board and confirm the specific job id.
  const AS_UUID = '00fd8024-7804-4278-a38b-c9d60d929dbb';
  const asApi = resolveAtsApi(`https://jobs.ashbyhq.com/deepgram/${AS_UUID}`);
  if (asApi?.ats === 'ashby'
      && asApi.apiUrl === 'https://api.ashbyhq.com/posting-api/job-board/deepgram'
      && asApi.parts?.jobId === AS_UUID
      && typeof asApi.interpret === 'function') {
    pass('resolveAtsApi maps an Ashby posting to its org job-board API URL');
  } else {
    fail(`Ashby API URL wrong: ${JSON.stringify(asApi)}`);
  }
  // The /application apply-link variant must resolve to the same org + job id.
  const asApply = resolveAtsApi(`https://jobs.ashbyhq.com/deepgram/${AS_UUID}/application`);
  if (asApply?.ats === 'ashby' && asApply.parts?.org === 'deepgram' && asApply.parts?.jobId === AS_UUID) {
    pass('resolveAtsApi handles the Ashby /application apply-link variant');
  } else {
    fail(`Ashby /application variant not resolved: ${JSON.stringify(asApply)}`);
  }
  // A bare board root (no job id) isn't a specific posting → null → Playwright.
  if (resolveAtsApi('https://jobs.ashbyhq.com/deepgram') === null) {
    pass('resolveAtsApi returns null for an Ashby board root (no job id)');
  } else {
    fail('resolveAtsApi should not treat an Ashby board root as a posting');
  }
  // classifyAshbyBoard — pure per-job liveness from the board payload.
  const asListed = classifyAshbyBoard({ jobs: [{ id: AS_UUID, isListed: true }] }, AS_UUID);
  const asAbsent = classifyAshbyBoard({ jobs: [{ id: 'other-id', isListed: true }] }, AS_UUID);
  const asUnlisted = classifyAshbyBoard({ jobs: [{ id: AS_UUID, isListed: false }] }, AS_UUID);
  const asBadShape = classifyAshbyBoard({ notJobs: [] }, AS_UUID);
  if (asListed?.result === 'active'
      && asAbsent?.result === 'expired'
      && asUnlisted?.result === 'expired'
      && asBadShape === null) {
    pass('classifyAshbyBoard: listed→active, absent/unlisted→expired, bad shape→null');
  } else {
    fail(`classifyAshbyBoard wrong: listed=${JSON.stringify(asListed)} absent=${JSON.stringify(asAbsent)} unlisted=${JSON.stringify(asUnlisted)} badShape=${JSON.stringify(asBadShape)}`);
  }
  // checkLivenessViaApi — the fetch/Response orchestration around the pure helpers:
  // a 200 with an org-level `interpret` (Ashby) is awaited and parsed, a per-job 200
  // (Greenhouse) is live as-is, 404 is expired, and a rejected fetch (network error,
  // or an aborted timeout — same code path) is inconclusive → null. Mock global.fetch
  // so no network is hit; restore it in finally.
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ status: 200, json: async () => ({ jobs: [{ id: AS_UUID, isListed: true }] }) });
    const cvAshbyLive = await checkLivenessViaApi(`https://jobs.ashbyhq.com/deepgram/${AS_UUID}`);
    globalThis.fetch = async () => ({ status: 200, json: async () => ({ jobs: [] }) });
    const cvAshbyGone = await checkLivenessViaApi(`https://jobs.ashbyhq.com/deepgram/${AS_UUID}`);
    // 200 but a malformed board (no `jobs` array): interpret returns null, so the
    // orchestration must fall through to null (→ Playwright), not a false verdict.
    globalThis.fetch = async () => ({ status: 200, json: async () => ({}) });
    const cvAshbyMalformed = await checkLivenessViaApi(`https://jobs.ashbyhq.com/deepgram/${AS_UUID}`);
    globalThis.fetch = async () => ({ status: 200 });
    const cvGhLive = await checkLivenessViaApi('https://boards.greenhouse.io/acme/jobs/4567890');
    globalThis.fetch = async () => ({ status: 404 });
    const cvGone = await checkLivenessViaApi('https://boards.greenhouse.io/acme/jobs/4567890');
    globalThis.fetch = async () => { throw new Error('network down'); };
    const cvErr = await checkLivenessViaApi('https://boards.greenhouse.io/acme/jobs/4567890');
    const wdUrl = 'https://acme.wd1.myworkdayjobs.com/External/job/Toronto-ON-CAN/Agentic-AI-Engineer_R260010125';
    globalThis.fetch = async () => ({ status: 200 });
    const cvWdLive = await checkLivenessViaApi(wdUrl);
    globalThis.fetch = async () => ({ status: 404 });
    const cvWdGone = await checkLivenessViaApi(wdUrl);
    // Lever: unlike Greenhouse/Workday, a 404 on the public postings API is NOT
    // authoritative proof of removal. Lever's Confidential/Internal Postings
    // feature explicitly excludes some live postings from the public API while
    // the direct jobs.lever.co page keeps serving them (real-world repro:
    // Simbe Robotics and Enable postings, 2026-08-09 — api.lever.co 404s, the
    // live page renders the real title with a working Apply control). So a
    // Lever 404/410 must fall through to Playwright (null), not conclude
    // expired outright, the same "let the browser decide" treatment other
    // ambiguous cases already get.
    const lvUrl = 'https://jobs.lever.co/acme/abc-123-def';
    globalThis.fetch = async () => ({ status: 200 });
    const cvLvLive = await checkLivenessViaApi(lvUrl);
    globalThis.fetch = async () => ({ status: 404 });
    const cvLvGone = await checkLivenessViaApi(lvUrl);
    globalThis.fetch = async () => ({ status: 410 });
    const cvLvGone410 = await checkLivenessViaApi(lvUrl);
    if (cvAshbyLive?.result === 'active' && cvAshbyLive?.code === 'ashby_api_ok'
        && cvAshbyGone?.result === 'expired' && cvAshbyGone?.code === 'ashby_api_unlisted'
        && cvAshbyMalformed === null
        && cvGhLive?.result === 'active'
        && cvGone?.result === 'expired'
        && cvErr === null
        && cvWdLive?.result === 'active' && cvWdLive?.code === 'workday_api_ok'
        && cvWdGone?.result === 'expired' && cvWdGone?.code === 'workday_api_gone') {
      pass('checkLivenessViaApi: 200→interpret (Ashby), malformed→null, greenhouse/workday 200→active, 404→expired, fetch error→null');
    } else {
      fail(`checkLivenessViaApi wrong: ashbyLive=${JSON.stringify(cvAshbyLive)} ashbyGone=${JSON.stringify(cvAshbyGone)} malformed=${JSON.stringify(cvAshbyMalformed)} ghLive=${JSON.stringify(cvGhLive)} gone=${JSON.stringify(cvGone)} err=${JSON.stringify(cvErr)} wdLive=${JSON.stringify(cvWdLive)} wdGone=${JSON.stringify(cvWdGone)}`);
    }
    if (cvLvLive?.result === 'active' && cvLvLive?.code === 'lever_api_ok'
        && cvLvGone === null
        && cvLvGone410 === null) {
      pass('checkLivenessViaApi: Lever 200→active, 404/410→null (inconclusive, unlike Greenhouse/Workday — Confidential Postings can 404 on the public API while still live)');
    } else {
      fail(`checkLivenessViaApi (Lever) wrong: live=${JSON.stringify(cvLvLive)} gone404=${JSON.stringify(cvLvGone)} gone410=${JSON.stringify(cvLvGone410)}`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  // Headed-fallback-on-challenge path (liveness-browser.mjs). Fake Playwright
  // pages script the goto/evaluate calls so we can exercise the wrapper without
  // launching a browser. checkUrlLiveness reads body text first, apply controls
  // second — the fake returns them in that order.
  const { checkUrlLiveness, checkUrlLivenessWithFallback, isChallengeResult, jitteredDelayMs } =
    await import(pathToFileURL(join(ROOT, 'src/liveness/browser.mjs')).href);

  const disabled = jitteredDelayMs(0) === 0 && jitteredDelayMs(-1) === 0;
  let inRange = true;
  for (let i = 0; i < 200; i += 1) {
    const d = jitteredDelayMs(5000);
    if (d < 5000 || d >= 10000) { inRange = false; break; }
  }
  if (disabled && inRange) {
    pass('jitteredDelayMs returns 0 when disabled and stays in [base, 2*base)');
  } else {
    fail(`jitteredDelayMs out of spec (disabled=${disabled}, inRange=${inRange})`);
  }

  const fakePage = ({ status, finalUrl, bodyText, applyControls }) => {
    let evalCall = 0;
    return {
      async goto() { return { status: () => status }; },
      async waitForTimeout() {},
      url() { return finalUrl; },
      async evaluate() { evalCall += 1; return evalCall === 1 ? bodyText : applyControls; },
    };
  };
  const URL = 'https://www.pracuj.pl/praca/sap-consultant,oferta,1004870954';
  const challengePage = () => fakePage({
    status: 403,
    finalUrl: URL,
    bodyText: 'Just a moment... Performing security verification. Ray ID: abc123. Cloudflare.',
    applyControls: [],
  });
  const livePage = () => fakePage({
    status: 200,
    finalUrl: URL,
    bodyText: 'Administrator SAP Utilities. '.repeat(20),
    applyControls: ['Apply for this job'],
  });

  // --- iframe-embedded postings -------------------------------------------
  // Some ATS (iCIMS) render the posting inside a same-origin iframe and leave
  // the top-level document as a ~13-character shell, which used to reach
  // insufficient_content and return `expired` for a live job.
  //
  // `fillAfter` models the part that made the first attempt at this fix a
  // no-op: the frame ATTACHES immediately but POPULATES late (measured 0 chars
  // at 2000ms, 3887 at 4000ms), so a reader that does not wait sees an empty
  // document and nothing changes.
  const framedPage = ({ status = 200, finalUrl, shellText = 'Careers', frames = [] }) => {
    const page = {};
    const main = { __main: true };
    const built = frames.map((spec) => {
      let textReads = 0;
      return {
        url: () => spec.url,
        async evaluate(fn) {
          // Both extractors mention innerText, so discriminate on the selector
          // call that only the apply-control extractor makes.
          const isControls = String(fn).includes('querySelectorAll');
          const filled = textReads >= (spec.fillAfter ?? 0);
          if (!isControls) textReads += 1;
          if (isControls) return filled ? (spec.controls ?? []) : [];
          return filled ? spec.text : '';
        },
      };
    });
    let evalCall = 0;
    Object.assign(page, {
      async goto() { return { status: () => status }; },
      async waitForTimeout() {},
      url() { return finalUrl; },
      frames() { return [main, ...built]; },
      mainFrame() { return main; },
      async evaluate() { evalCall += 1; return evalCall === 1 ? shellText : []; },
    });
    return page;
  };

  const SHELL = 'https://careers-example.icims.com/jobs/1/role/job';
  const framedLive = await checkUrlLiveness(framedPage({
    finalUrl: SHELL,
    frames: [{ url: SHELL + '?in_iframe=1', text: 'Senior Analyst. '.repeat(30), controls: ['Apply for this job online'], fillAfter: 2 }],
  }), SHELL);
  if (framedLive.result === 'active' && framedLive.code === 'apply_control_visible') {
    pass('liveness reads a same-origin posting frame that populates late');
  } else {
    fail(`late-filling posting frame not read: ${JSON.stringify(framedLive)}`);
  }

  const crossOrigin = await checkUrlLiveness(framedPage({
    finalUrl: SHELL,
    frames: [{ url: 'https://ads.example.net/widget', text: 'Sponsored. '.repeat(30), controls: ['Apply now'] }],
  }), SHELL);
  if (crossOrigin.result === 'expired' && crossOrigin.code === 'insufficient_content') {
    pass('a cross-origin frame cannot make an empty shell look active');
  } else {
    fail(`cross-origin frame leaked into the verdict: ${JSON.stringify(crossOrigin)}`);
  }

  const goneWithFrame = await checkUrlLiveness(framedPage({
    status: 410,
    finalUrl: SHELL,
    frames: [{ url: SHELL + '?in_iframe=1', text: 'Job not found. '.repeat(30), controls: ['Apply for this job online'] }],
  }), SHELL);
  if (goneWithFrame.result === 'expired' && goneWithFrame.code === 'http_gone') {
    pass('HTTP 410 still wins over a frame carrying an apply control');
  } else {
    fail(`410 precedence lost to frame aggregation: ${JSON.stringify(goneWithFrame)}`);
  }

  // A 410 must not pay the frame poll: the status already decided it, and a
  // dead posting whose error page renders into an iframe would otherwise wait
  // for that error page to fill before saying what it knew at byte one.
  // Count only the 500ms poll waits; the 2000ms hydration wait always happens.
  let pollWaits = 0;
  const gonePage = framedPage({
    status: 410,
    finalUrl: SHELL,
    frames: [{ url: SHELL + '?in_iframe=1', text: '', controls: [], fillAfter: 999 }],
  });
  gonePage.waitForTimeout = async (ms) => { if (ms === 500) pollWaits += 1; };
  const goneFast = await checkUrlLiveness(gonePage, SHELL);
  if (goneFast.result === 'expired' && goneFast.code === 'http_gone' && pollWaits === 0) {
    pass('HTTP 410 short-circuits before the frame poll (no wait spent)');
  } else {
    fail(`410 did not short-circuit: ${JSON.stringify(goneFast)}, poll waits=${pollWaits}`);
  }

  const legacyDouble = await checkUrlLiveness(livePage(), URL);
  if (legacyDouble.result === 'active') {
    pass('a page object without frames()/mainFrame() still returns a top-level verdict');
  } else {
    fail(`frame aggregation broke a frameless page object: ${JSON.stringify(legacyDouble)}`);
  }

  if (isChallengeResult({ result: 'uncertain', code: 'bot_challenge' }) &&
      isChallengeResult({ result: 'uncertain', code: 'access_blocked' }) &&
      !isChallengeResult({ result: 'expired', code: 'http_gone' }) &&
      !isChallengeResult({ result: 'active', code: 'apply_control_visible' })) {
    pass('isChallengeResult flags only bot_challenge/access_blocked uncertains');
  } else {
    fail('isChallengeResult misclassified a result');
  }

  const fellBackToActive = await checkUrlLivenessWithFallback(challengePage(), URL, {
    getHeadedPage: async () => livePage(),
  });
  if (fellBackToActive.result === 'active') {
    pass('Headed fallback recovers a challenge-blocked page as active');
  } else {
    fail(`Headed fallback did not recover page: ${fellBackToActive.result} (${fellBackToActive.code})`);
  }

  const noProvider = await checkUrlLivenessWithFallback(challengePage(), URL, {});
  if (noProvider.result === 'uncertain' && noProvider.code === 'bot_challenge') {
    pass('No fallback provider keeps the original challenge result');
  } else {
    fail(`Missing provider changed result to ${noProvider.result} (${noProvider.code})`);
  }

  const stillBlocked = await checkUrlLivenessWithFallback(challengePage(), URL, {
    getHeadedPage: async () => challengePage(),
  });
  if (stillBlocked.result === 'uncertain' && stillBlocked.code === 'bot_challenge'
      && /headed retry also blocked/.test(stillBlocked.reason)) {
    pass('Persistent challenge stays uncertain after headed retry (never upgraded to expired)');
  } else {
    fail(`Persistent challenge mishandled: ${stillBlocked.result} (${stillBlocked.code})`);
  }

  const noHeadedAvailable = await checkUrlLivenessWithFallback(challengePage(), URL, {
    getHeadedPage: async () => null, // headed launch failed (no display)
  });
  if (noHeadedAvailable.result === 'uncertain' && noHeadedAvailable.code === 'bot_challenge') {
    pass('Headless-only environment degrades to original challenge result');
  } else {
    fail(`No-display degrade path wrong: ${noHeadedAvailable.result} (${noHeadedAvailable.code})`);
  }

  // SSRF guard — `rejectPrivateOrInvalid` has to refuse every URL whose host
  // resolves to loopback / private / link-local space. The earlier guard only
  // matched literal IPv4 patterns and bracketless IPv6, so several Chromium-
  // routable bypasses (0.0.0.0, [::], [::1] (bracketed), [::ffff:127.0.0.1],
  // localhost.) slipped through. These cases keep that regression covered.
  const { rejectPrivateOrInvalid, setHostResolver } = await import(
    pathToFileURL(join(ROOT, 'src/liveness/browser.mjs')).href
  );
  const blockCases = [
    ['http://0.0.0.0/admin', 'IPv4 all-zeros (Linux routes to loopback)'],
    ['http://[::]/', 'IPv6 all-zeros (Linux routes to loopback)'],
    ['http://[::1]/', 'IPv6 loopback (brackets included in url.hostname)'],
    ['http://[::ffff:127.0.0.1]/', 'IPv4-mapped IPv6 loopback (dotted form)'],
    ['http://[::ffff:7f00:1]/', 'IPv4-mapped IPv6 loopback (hex form)'],
    ['http://[::ffff:169.254.169.254]/', 'IPv4-mapped IPv6 link-local (cloud metadata)'],
    ['http://[fc00::1]/', 'IPv6 ULA (private)'],
    ['http://[fe80::1]/', 'IPv6 link-local'],
    ['http://localhost./', 'FQDN-trailing-dot localhost'],
    ['http://localhost.localdomain/', 'localhost.localdomain alias'],
    ['http://169.254.169.254/latest/meta-data/', 'cloud metadata IPv4 link-local'],
    ['http://10.0.0.5/', 'IPv4 RFC1918'],
  ];
  let blockMissed = 0;
  for (const [url, label] of blockCases) {
    const verdict = rejectPrivateOrInvalid(url);
    if (verdict?.code !== 'blocked_host') {
      fail(`SSRF guard missed ${label}: ${url} → ${verdict ? verdict.code : 'allowed'}`);
      blockMissed += 1;
    }
  }
  if (blockMissed === 0) pass(`SSRF guard blocks ${blockCases.length} known bypass vectors`);

  const allowCases = [
    'https://boards.greenhouse.io/example/jobs/123',
    'https://jobs.lever.co/example/abc-def',
    'https://example.com/careers/role',
    'https://www.pracuj.pl/praca/role,oferta,1234567',
  ];
  let allowDenied = 0;
  for (const url of allowCases) {
    if (rejectPrivateOrInvalid(url) !== null) {
      fail(`SSRF guard false-positive on legitimate ATS URL: ${url}`);
      allowDenied += 1;
    }
  }
  if (allowDenied === 0) pass('SSRF guard lets legitimate ATS URLs through');

  const protoCase = rejectPrivateOrInvalid('file:///etc/passwd');
  if (protoCase?.code === 'unsupported_protocol') {
    pass('SSRF guard rejects unsupported protocol');
  } else {
    fail(`SSRF guard let unsupported protocol through: ${protoCase?.code ?? 'allowed'}`);
  }

  // SSRF redirect routing tests.
  //
  // The resolver is injected rather than mocked on the dns module (#2386): the
  // guard calls the ESM namespace bindings of `dns/promises`, which no mock can
  // reach, so the previous `mock.method(dnsModule.default, …)` stub never
  // applied. The test passed anyway — the real resolver found nothing for
  // `example-ssrf-blocked.local` and the guard blocked on the empty address list,
  // so the loopback-rejection branch under test was never executed, and each
  // run spent ~12s waiting for mDNS/LLMNR to time out. The injected resolver
  // hands back a loopback address, which is the case that matters, and keeps
  // the whole section off the network.
  const restoreHostResolver = setHostResolver(async (hostname) => {
    if (hostname === 'example-ssrf-blocked.local') return ['127.0.0.1'];
    // A shut-down analytics vendor: the name still appears in the page, but it
    // resolves to nothing at all. Distinct from the loopback case above, which
    // resolves fine and is blocked for being private.
    if (hostname === 'dead-analytics-vendor.invalid') return [];
    // Every other host in this section is a stand-in for a normal public site.
    return ['93.184.216.34'];
  });

  try {
    let routeCallback = null;
    const mockPageInstance = {
      _blockedByGuard: null,
      async route(pattern, callback) {
        routeCallback = callback;
      },
      async goto() {
        if (routeCallback) {
          let aborted = false;
          const mockRoute = {
            request: () => ({ url: () => 'http://example-ssrf-blocked.local/sensitive-internal' }),
            abort: async () => {
              aborted = true;
            },
            continue: async () => {}
          };
          await routeCallback(mockRoute);
          if (aborted) {
            throw new Error('net::ERR_BLOCKED_BY_CLIENT');
          }
        }
        return { status: () => 200 };
      },
      async waitForTimeout() {},
      url() { return 'https://example.com/redirected'; },
      async evaluate() { return 'body text'; }
    };

    const redirectResult = await checkUrlLiveness(mockPageInstance, 'https://example.com/public-landing');
    // The reason has to name the loopback address. `blocked_host` alone is also
    // what an unresolvable host produces, so asserting on the code by itself
    // cannot tell "guard rejected 127.0.0.1" from "host resolved to nothing" —
    // that ambiguity is exactly what hid the broken mock (#2386).
    if (redirectResult.result === 'uncertain' && redirectResult.code === 'blocked_host'
        && /private target IP 127\.0\.0\.1/.test(redirectResult.reason ?? '')) {
      pass('SSRF redirect guard blocks redirects/subresources to private IPs via routing');
    } else {
      fail(`SSRF redirect guard failed to block: ${JSON.stringify(redirectResult)}`);
    }

    let legitimateRouteCallback = null;
    const mockPageLegitimate = {
      _blockedByGuard: null,
      async route(pattern, callback) {
        legitimateRouteCallback = callback;
      },
      async goto() {
        if (legitimateRouteCallback) {
          let continued = false;
          const mockRoute = {
            request: () => ({ url: () => 'https://example.com/assets/logo.png' }),
            abort: async () => {},
            continue: async () => {
              continued = true;
            }
          };
          await legitimateRouteCallback(mockRoute);
          if (!continued) {
            throw new Error('Blocked legitimate request');
          }
        }
        return { status: () => 200 };
      },
      async waitForTimeout() {},
      url() { return 'https://example.com'; },
      async evaluate(fn) {
        const fnStr = fn.toString();
        if (fnStr.includes('body')) {
          return 'legitimate page body';
        }
        return ['Apply'];
      }
    };

    const legitimateResult = await checkUrlLiveness(mockPageLegitimate, 'https://example.com');
    if (legitimateResult.result === 'active') {
      pass('SSRF redirect guard allows legitimate subresource requests');
    } else {
      fail(`SSRF redirect guard blocked legitimate requests: ${JSON.stringify(legitimateResult)}`);
    }

    // A dead THIRD-PARTY host must not decide the verdict for the posting.
    // Analytics vendors get shut down and their script tags stay in career
    // pages forever; without this, every posting on such a page reports
    // uncertain. The route double here is real-shaped (isNavigationRequest and
    // frame), because that is the only way the guard can tell a subresource
    // from the main document.
    const deadThirdParty = (navigation) => {
      let cb = null;
      let abortCount = 0;
      const main = {};
      return {
        _blockedByGuard: null,
        // The verdict is only half the claim. The other half is that the egress
        // guard still ABORTS the request in both cases — relaxing the verdict
        // must not quietly start letting a non-resolving host through.
        get abortCount() { return abortCount; },
        mainFrame: () => main,
        async route(_pattern, callback) { cb = callback; },
        async goto() {
          await cb({
            request: () => ({
              url: () => 'https://dead-analytics-vendor.invalid/widget.js',
              isNavigationRequest: () => navigation,
              frame: () => (navigation ? main : {}),
            }),
            abort: async () => { abortCount += 1; },
            continue: async () => {},
          });
          return { status: () => 200 };
        },
        async waitForTimeout() {},
        url: () => 'https://careers.example.com/jobs/1',
        async evaluate() {
          this._n = (this._n || 0) + 1;
          return this._n === 1 ? 'Senior Analyst. '.repeat(30) : ['Apply for this job'];
        },
      };
    };

    const subresourcePage = deadThirdParty(false);
    const subresourceDead = await checkUrlLiveness(subresourcePage, 'https://careers.example.com/jobs/1');
    if (subresourceDead.result === 'active' && subresourcePage.abortCount === 1) {
      pass('a dead third-party subresource is still aborted, but no longer decides the verdict');
    } else {
      fail(
        `dead third-party subresource handled wrongly: ${JSON.stringify(subresourceDead)}, ` +
        `aborts=${subresourcePage.abortCount} (want result active, aborts 1)`
      );
    }

    const mainDocPage = deadThirdParty(true);
    const mainDocDead = await checkUrlLiveness(mainDocPage, 'https://careers.example.com/jobs/1');
    if (mainDocDead.result === 'uncertain' && mainDocDead.code === 'blocked_host' && mainDocPage.abortCount === 1) {
      pass('a non-resolving MAIN DOCUMENT is aborted and still returns blocked_host');
    } else {
      fail(
        `main-document DNS failure handled wrongly: ${JSON.stringify(mainDocDead)}, ` +
        `aborts=${mainDocPage.abortCount} (want uncertain/blocked_host, aborts 1)`
      );
    }
  } finally {
    // Always put the real resolver back, even if an assertion above throws:
    // a leaked stub would silently answer for every later suite in this process.
    restoreHostResolver();
  }
} catch (e) {
  fail(`Liveness classification tests crashed: ${e.message}`);
}

// ── 3b. ARCHIVE-POSTING EGRESS GUARD (#1956) ────────────────────
//
// src/postings/archive.ts drives Playwright at a URL the user pastes in (or that
// arrives via data/pipeline.md), and used to navigate with zero egress
// safeguards — so a hostile posting link could render an internal service or a
// cloud metadata endpoint straight into a PDF. It now wires up the *same*
// two-layer guard liveness-browser.mjs exports rather than carrying a second
// implementation, so these tests pin the wiring, not a copy of the guard logic.
try {
  const { archiveUrl, installEgressGuard } = await import(
    pathToFileURL(join(ROOT, 'src/postings/archive.ts')).href
  );
  const { setHostResolver } = await import(
    pathToFileURL(join(ROOT, 'src/liveness/browser.mjs')).href
  );

  // Stop each run the moment navigation starts: everything after goto() is PDF
  // rendering and a writeFile into jds/, which these assertions don't need and
  // must not perform.
  const STOP = 'archive-guard-test-stop';

  // Records what the guard did, and never lets the flow reach page.pdf().
  function makeMockBrowser({ landedUrl = 'https://example.com/job/1' } = {}) {
    const state = { routeCallback: null, contextCreated: false, closed: false };
    const context = {
      async route(pattern, callback) {
        state.pattern = pattern;
        state.routeCallback = callback;
      },
      async newPage() {
        return {
          async goto() {
            if (state.stopAtGoto) throw new Error(STOP);
            return { status: () => 200 };
          },
          url: () => landedUrl,
          async waitForTimeout() { throw new Error(STOP); },
          async title() { return ''; },
          async $eval() { return ''; },
        };
      },
      async close() { state.closed = true; },
    };
    const browser = {
      async newContext() {
        state.contextCreated = true;
        return context;
      },
    };
    return { browser, state };
  }

  // Drives a registered route handler and reports the verdict it reached.
  async function runGuard(requestUrl) {
    const { browser, state } = makeMockBrowser();
    state.stopAtGoto = true;
    await archiveUrl(browser, 'https://example.com/job/1').catch(() => {});
    if (!state.routeCallback) return { registered: false };
    let verdict = null;
    await state.routeCallback({
      request: () => ({ url: () => requestUrl }),
      abort: async (code) => { verdict = { action: 'abort', code }; },
      continue: async () => { verdict = { action: 'continue' }; },
    });
    return { registered: true, verdict, pattern: state.pattern };
  }

  // 1. Pre-navigation refusal — an obviously-internal target must not reach
  //    Playwright at all, so no context is ever created.
  const { browser: preBrowser, state: preState } = makeMockBrowser();
  let preError = null;
  await archiveUrl(preBrowser, 'http://169.254.169.254/latest/meta-data/')
    .catch((err) => { preError = err; });
  if (preError && /restricted destination/.test(preError.message) && !preState.contextCreated) {
    pass('archive-posting refuses a private-IP target before opening a browser context');
  } else {
    fail(`archive-posting pre-navigation guard failed: error=${preError?.message ?? 'none'}, contextCreated=${preState.contextCreated}`);
  }

  // 2. The guard is registered on the context for every request, not just the
  //    page's first hop — a page-scoped route wouldn't cover the whole flow.
  const registration = await runGuard('https://example.com/assets/logo.png');
  if (registration.registered && registration.pattern === '**/*') {
    pass('archive-posting registers the egress guard on the context for all requests');
  } else {
    fail(`archive-posting did not register a context-wide route: ${JSON.stringify(registration)}`);
  }

  // 3. Legitimate subresources still go through — a guard that blocks
  //    everything would pass a naive block-only test while breaking archiving.
  if (registration.verdict?.action === 'continue') {
    pass('archive-posting egress guard allows legitimate public requests');
  } else {
    fail(`archive-posting egress guard blocked a legitimate request: ${JSON.stringify(registration.verdict)}`);
  }

  // 4. Redirect hop straight to a literal private address.
  const literalHop = await runGuard('http://10.0.0.5/internal');
  if (literalHop.verdict?.action === 'abort' && literalHop.verdict.code === 'blockedbyclient') {
    pass('archive-posting egress guard blocks a redirect hop to a literal private IP');
  } else {
    fail(`archive-posting egress guard let a private-IP hop through: ${JSON.stringify(literalHop.verdict)}`);
  }

  // 5. The case the literal-host check cannot see: a public-looking hostname
  //    that resolves into loopback. Without the DNS layer this hop is allowed,
  //    which is the whole reason validateUrlSecurity is reused here.
  const restoreArchiveResolver = setHostResolver(async (hostname) => (
    hostname === 'example-ssrf-blocked.local' ? ['127.0.0.1'] : ['93.184.216.34']
  ));
  try {
    const dnsHop = await runGuard('http://example-ssrf-blocked.local/sensitive-internal');
    if (dnsHop.verdict?.action === 'abort' && dnsHop.verdict.code === 'blockedbyclient') {
      pass('archive-posting egress guard blocks a hostname that resolves to loopback');
    } else {
      fail(`archive-posting egress guard missed a DNS-resolved private target: ${JSON.stringify(dnsHop.verdict)}`);
    }
  } finally {
    restoreArchiveResolver();
  }

  // 6. Landed-URL re-check after navigation. A first-hop-only check is the
  //    classic miss, so the settled URL is asserted too.
  const { browser: landedBrowser } = makeMockBrowser({ landedUrl: 'http://169.254.169.254/latest/meta-data/' });
  let landedError = null;
  await archiveUrl(landedBrowser, 'https://example.com/job/1')
    .catch((err) => { landedError = err; });
  if (landedError && /after redirect/.test(landedError.message)) {
    pass('archive-posting refuses to render a page that landed on a private address');
  } else {
    fail(`archive-posting landed-URL guard failed: ${landedError?.message ?? 'no error'}`);
  }

  if (typeof installEgressGuard !== 'function') {
    fail('archive-posting does not export installEgressGuard');
  }
} catch (e) {
  fail(`archive-posting egress guard tests crashed: ${e.message}`);
}

