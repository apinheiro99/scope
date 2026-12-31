// JazzHR (<tenant>.applytojob.com): the public job table at /apply/jobs carries title, location and URL; no key.
// Endpoint learned from kalil0321/ats-scrapers (MIT). The table has no date or description; retrieval reads the job page.
// @ts-ignore -- plain JS module
import { fetchText } from './_http.mjs';
// @ts-ignore -- plain JS module
import { decodeEntities } from './_html-entities.mjs';

const HOST_RE = /^https:\/\/([a-z0-9][a-z0-9-]*)\.applytojob\.com(?:[/?#]|$)/i;

const boardOrigin = (entry: any): string | null => {
  const tenant = HOST_RE.exec(entry.api || entry.careers_url || '')?.[1];
  return tenant ? `https://${tenant.toLowerCase()}.applytojob.com` : null;
};

const text = (html: string): string => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

export function parseJazzHrBoard(html: string, company: string, origin: string) {
  const jobs = [];
  for (const [, row] of html.matchAll(/<tr id="row_job_[^"]*"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const link = /class="job_title_link" href="\/apply\/jobs\/details\/([A-Za-z0-9]+)[^"]*">([\s\S]*?)<\/a>/.exec(row);
    if (!link) continue;
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)];
    jobs.push({ title: text(link[2]), url: `${origin}/apply/${link[1]}`, company, location: cells.length > 1 ? text(cells[cells.length - 1][1]) : '' });
  }
  return jobs;
}

export default {
  id: 'jazzhr',
  detect(entry: any) {
    const origin = boardOrigin(entry);
    return origin ? { url: `${origin}/apply/jobs` } : null;
  },
  async fetch(entry: any, ctx: any) {
    const origin = boardOrigin(entry);
    if (!origin) throw new Error(`jazzhr: cannot derive the board URL for ${entry.name}`);
    const html = await (ctx?.fetchText ?? fetchText)(`${origin}/apply/jobs`, { redirect: 'error' });
    return parseJazzHrBoard(html, entry.name, origin);
  },
};
