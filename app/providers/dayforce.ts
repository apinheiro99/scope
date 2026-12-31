// Dayforce: the career site's own job search. It asks for the anonymous anti-forgery token and cookie the site's
// /api/auth/csrf issues to any visitor; no login. Endpoints learned from kalil0321/ats-scrapers (MIT).
// @ts-ignore -- plain JS module
import { fetchResponse } from './_http.mjs';
import { htmlToStructuredText } from '../src/description-text.ts';

const SITE = 'https://jobs.dayforcehcm.com';
const BOARD_RE = /^https:\/\/jobs\.dayforcehcm\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)/;
const MAX_PAGES = 40;

const boardOf = (entry: any): { tenant: string; board: string } | null => {
  const m = BOARD_RE.exec(entry.api || entry.careers_url || '');
  return m && m[1] !== 'api' ? { tenant: m[1], board: m[2] } : null;
};

export function parseDayforceSearch(json: any, company: string, tenant: string, board: string) {
  if (!Array.isArray(json?.jobPostings)) throw new Error('dayforce: no jobPostings in the search response');
  return json.jobPostings.filter((p: any) => p.jobPostingId && p.jobTitle).map((p: any) => {
    const places = (p.postingLocations ?? []).map((l: any) => [l.cityName, l.stateCode, l.isoCountryCode].filter(Boolean).join(', ')).filter(Boolean);
    const location = [...new Set(places)].join(' · ');
    const postedAt = Date.parse(p.postingStartTimestampUTC);
    const description = htmlToStructuredText(p.jobDescription ?? '').trim();
    return {
      title: String(p.jobTitle).trim(),
      url: `${SITE}/en-US/${tenant}/${board}/jobs/${p.jobPostingId}`,
      company,
      location: p.hasVirtualLocation && !/remote/i.test(location) ? [location, 'Remote'].filter(Boolean).join(', ') : location,
      ...(Number.isNaN(postedAt) ? {} : { postedAt }),
      ...(description ? { description } : {}),
    };
  });
}

export default {
  id: 'dayforce',
  detect(entry: any) {
    const b = boardOf(entry);
    return b ? { url: `${SITE}/en-US/${b.tenant}/${b.board}` } : null;
  },
  async fetch(entry: any, ctx: any) {
    const b = boardOf(entry);
    if (!b) throw new Error(`dayforce: cannot derive the board URL for ${entry.name}`);
    const request = ctx?.fetchResponse ?? fetchResponse;
    const auth = await request(`${SITE}/api/auth/csrf`, { redirect: 'error' });
    const cookie = auth.headers.getSetCookie().map((c: string) => c.split(';')[0]).join('; ');
    const { csrfToken } = await auth.json();
    const jobs: any[] = [];
    for (let page = 0; page < (entry.max_pages ?? MAX_PAGES); page++) {
      const res = await request(`${SITE}/api/geo/${b.tenant}/jobposting/search`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie },
        body: JSON.stringify({ clientNamespace: b.tenant, jobBoardCode: b.board, cultureCode: 'en-US', paginationStart: jobs.length }),
      });
      const json = await res.json();
      const found = parseDayforceSearch(json, entry.name, b.tenant, b.board);
      jobs.push(...found);
      if (!found.length || jobs.length >= (json.maxCount ?? 0)) break;
    }
    return jobs;
  },
};
