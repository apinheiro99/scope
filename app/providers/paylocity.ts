// Paylocity Recruiting: the public board page carries every open job in `window.pageData`; no key, one request per board.
// Endpoint learned from kalil0321/ats-scrapers (MIT). The list has no description; the job page publishes JSON-LD, which
// retrieval reads.
// @ts-ignore -- plain JS module
import { fetchText } from './_http.mjs';

const BOARD_RE = /^https:\/\/recruiting\.paylocity\.com\/recruiting\/jobs\/All\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i;

const JOB_RE = /^https:\/\/recruiting\.paylocity\.com\/recruiting\/jobs\/Details\/\d+/i;
const BOARD_LINK_RE = /\/recruiting\/jobs\/All\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i;
const boardById = (id: string): string => `https://recruiting.paylocity.com/Recruiting/Jobs/All/${id}`;

const boardUrl = (entry: any): string | null => {
  const id = BOARD_RE.exec(entry.api || entry.careers_url || '')?.[1];
  return id ? boardById(id) : null;
};

export function parsePaylocityBoard(html: string, company: string) {
  const data = /window\.pageData\s*=\s*(\{.*\});/.exec(html)?.[1];
  if (!data) throw new Error('paylocity: no window.pageData in the board page');
  const rows: any[] = JSON.parse(data).Jobs ?? [];
  return rows.filter((r) => r.JobId && r.JobTitle && !r.IsInternal).map((r) => {
    const place = r.JobLocation ?? {};
    const location = [place.City, place.State, place.Country].filter(Boolean).join(', ') || r.LocationName || '';
    const postedAt = Date.parse(r.PublishedDate);
    return {
      title: String(r.JobTitle).trim(),
      url: `https://recruiting.paylocity.com/Recruiting/Jobs/Details/${r.JobId}`,
      company,
      location: r.IsRemote && !/remote/i.test(location) ? [location, 'Remote'].filter(Boolean).join(', ') : location,
      ...(Number.isNaN(postedAt) ? {} : { postedAt }),
    };
  });
}

export default {
  id: 'paylocity',
  detect(entry: any) {
    const url = boardUrl(entry);
    return url ? { url } : null;
  },
  // A job link does not name its board; the job page links to it.
  async boardOfPosting(url: string, ctx?: any): Promise<string | null> {
    if (!JOB_RE.test(url)) return null;
    const id = BOARD_LINK_RE.exec(await (ctx?.fetchText ?? fetchText)(url, { redirect: 'error' }))?.[1];
    return id ? boardById(id) : null;
  },
  async fetch(entry: any, ctx: any) {
    const url = boardUrl(entry);
    if (!url) throw new Error(`paylocity: cannot derive the board URL for ${entry.name}`);
    // A retired board redirects to "Job Not Found": refuse to follow it.
    return parsePaylocityBoard(await (ctx?.fetchText ?? fetchText)(url, { redirect: 'error' }), entry.name);
  },
};
