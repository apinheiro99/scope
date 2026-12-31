// tests/support/gmail-golden-corpus.ts — synthetic, sanitized Gmail messages for the
// golden replay of the real Gmail Intake (Taiga SCOPE Story #187 / Task #200,
// Epic #186 gate G0). Each message pins current behavior INCLUDING known defects
// (Issues #178, #179, #180, #182): the golden file records what the system does
// today, not what it should do. Job URLs point at the fake endpoint so the real
// resolveCanonical runs offline; `P` is substituted with its port.
import type { Plan } from './gmail-fault-harness.ts';

export interface GoldenMessage {
  id: string;
  /** Known defect(s) this message characterizes (kept as documentation). */
  pins: string;
  from: string;
  subject: string;
  html: string;
}

const link = (path: string) => `<a href="http://127.0.0.1:P${path}">open</a>`;
// Koch Davis is a retired source (Issue #443): its links are per-email captcha gates on the REAL host, never the fake endpoint.
const kochLink = (payload: string) => `<a href="https://kochdavisjobs.com/redirect/job-captcha?payload=${payload}">open</a>`;

export const GOLDEN_MESSAGES: GoldenMessage[] = [
  {
    id: 'g01-normal-two-links',
    pins: 'baseline; #179 (subject company/title applied to every link of a digest)',
    from: 'Job Alerts <jobalerts@board-one.test>',
    subject: 'Acme Corp - Senior Engineer',
    html: `<p>Two openings</p>${link('/jobs/1001/view')}${link('/jobs/1002/view')}<p>unsubscribe</p>`,
  },
  {
    id: 'g02-opaque-tracking-links',
    pins: '#178 (opaque click-tracking links are not recognized as job links -> zero candidates)',
    from: 'MyJobHelper <alerts@board-two.test>',
    subject: '5 new jobs for you',
    html: `<p>Jobs</p>${link('/click/ZXlKaGJHY2lPaUpJVXpJMU5pSjk?t=abc')}${link('/click/QWJjZGVmZ2hpamtsbW5vcA?t=def')}`,
  },
  {
    id: 'g03-digest-seven-links',
    pins: '#180 (links after the 5th are dropped and the message is still marked processed); #179',
    from: 'Job Alerts <jobalerts@board-one.test>',
    subject: 'There are 7 new jobs matching your saved search: Data Analyst',
    html: `<p>Digest</p>${[2001, 2002, 2003, 2004, 2005, 2006, 2007].map((n) => link(`/jobs/${n}/view`)).join('')}`,
  },
  {
    id: 'g04-captcha-redirect-first',
    pins: '#182 (per-email unique redirect payload: same job is never deduplicated)',
    from: 'Koch Davis <alerts@kochdavisjobs.com>',
    subject: 'Initech - Support Specialist',
    html: `<p>Match</p>${kochLink('payload-AAAA1111')}`,
  },
  {
    id: 'g05-captcha-redirect-second',
    pins: '#182 (second digest, same job, different payload)',
    from: 'Koch Davis <alerts@kochdavisjobs.com>',
    subject: 'Initech - Support Specialist',
    html: `<p>Match again</p>${kochLink('payload-BBBB2222')}`,
  },
  {
    id: 'g06-lifecycle-correspondence',
    pins: 'denylist: application lifecycle mail is rejected before link extraction',
    from: 'Globex Recruiting <recruiting@globex.test>',
    subject: 'Your application to Globex',
    html: `<p>Thank you for applying. We regret to inform you.</p>${link('/jobs/3001/view')}`,
  },
  {
    id: 'g07-duplicate-with-tracking-param',
    pins: 'dedup: tracking params are stripped, so this equals g01 link 1001',
    from: 'Job Alerts <jobalerts@board-one.test>',
    subject: 'Acme Corp - Senior Engineer',
    html: `<p>Again</p>${link('/jobs/1001/view?utm_source=mail')}`,
  },
];

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

export function gmailMessageBody(m: GoldenMessage, port: number) {
  return {
    id: m.id,
    labelIds: ['L1'],
    payload: {
      mimeType: 'text/html',
      headers: [
        { name: 'From', value: m.from },
        { name: 'Subject', value: m.subject },
        { name: 'Date', value: 'Fri, 09 Oct 2026 12:00:00 +0000' },
      ],
      body: { data: b64url(m.html.replaceAll('127.0.0.1:P', `127.0.0.1:${port}`)) },
    },
  };
}

/** Plan for the fake Google: lists the corpus, serves each message, answers job-URL probes with 200. */
export function goldenPlan(port: number): Plan {
  return (kind, req) => {
    const path = (req.url || '').split('?')[0];
    if (kind === 'list') return { body: { messages: GOLDEN_MESSAGES.map((m) => ({ id: m.id })), resultSizeEstimate: GOLDEN_MESSAGES.length } };
    const msg = GOLDEN_MESSAGES.find((m) => path.endsWith(`/messages/${m.id}`));
    if (kind === 'get' && msg) return { body: gmailMessageBody(msg, port) };
    if (kind === 'get' && path.startsWith('/jobs/')) return { status: 200, raw: '<html>job</html>', contentType: 'text/html' };
    return undefined;
  };
}
