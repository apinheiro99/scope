// Hireology: the public careers API returns every open job with description, places and creation date; no token.
// Endpoint learned from kalil0321/ats-scrapers (MIT).
// @ts-ignore -- plain JS module
import { fetchJson } from './_http.mjs';
import { htmlToStructuredText } from '../src/description-text.ts';

// The careers page, or the endpoint detect() returns for it (stored as the source `api`).
const BOARD_RE = /^https:\/\/(?:careers\.hireology\.com\/|api\.hireology\.com\/v2\/public\/careers\/)([^/?#]+)/i;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

const tenantOf = (entry: any): string | null => BOARD_RE.exec(entry.api || entry.careers_url || '')?.[1].toLowerCase() ?? null;

export function parseHireologyJobs(json: any, company: string) {
  if (!Array.isArray(json?.data)) throw new Error('hireology: no data in the careers response');
  return json.data.filter((j: any) => j.name && j.career_site_url?.startsWith('https://careers.hireology.com/')).map((j: any) => {
    const places = (j.locations ?? []).map((l: any) => [l.city, l.state].filter(Boolean).join(', ')).filter(Boolean);
    const location = [...new Set(places)].join(' · ');
    const postedAt = Date.parse(j.created_at);
    const description = htmlToStructuredText(j.job_description ?? '').trim();
    return {
      title: String(j.name).trim(),
      url: j.career_site_url,
      company,
      location: j.remote && !/remote/i.test(location) ? [location, 'Remote'].filter(Boolean).join(', ') : location,
      ...(Number.isNaN(postedAt) ? {} : { postedAt }),
      ...(description ? { description } : {}),
    };
  });
}

export default {
  id: 'hireology',
  detect(entry: any) {
    const tenant = tenantOf(entry);
    return tenant ? { url: `https://api.hireology.com/v2/public/careers/${tenant}` } : null;
  },
  async fetch(entry: any, ctx: any) {
    const tenant = tenantOf(entry);
    if (!tenant) throw new Error(`hireology: cannot derive the board URL for ${entry.name}`);
    const jobs = [];
    for (let page = 1; page <= (entry.max_pages ?? MAX_PAGES); page++) {
      const url = `https://api.hireology.com/v2/public/careers/${tenant}?page=${page}&page_size=${PAGE_SIZE}`;
      const json = await (ctx?.fetchJson ?? fetchJson)(url, { redirect: 'error' });
      jobs.push(...parseHireologyJobs(json, entry.name));
      if (!json.data.length || page * PAGE_SIZE >= (json.count ?? 0)) break;
    }
    return jobs;
  },
};
