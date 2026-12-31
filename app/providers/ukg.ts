// UKG Pro Recruiting (UltiPro): the public board's own search endpoint, anonymous, paged.
// Endpoint learned from kalil0321/ats-scrapers (MIT). The list carries only a brief description.
// @ts-ignore -- plain JS module
import { fetchJson } from './_http.mjs';

const BOARD_RE = /^https:\/\/((?:recruiting\d*\.ultipro\.(?:com|ca))|(?:[a-z0-9-]+\.rec\.pro\.ukg\.net))\/([A-Za-z0-9]+)\/JobBoard\/([0-9a-f-]{36})/i;
const PAGE_SIZE = 50;
const MAX_PAGES = 40;

const boardUrl = (entry: any): string | null => {
  const m = BOARD_RE.exec(entry.api || entry.careers_url || '');
  return m ? `https://${m[1].toLowerCase()}/${m[2]}/JobBoard/${m[3]}` : null;
};

const placeText = (place: any): string =>
  [place?.Address?.City, place?.Address?.State?.Code, place?.Address?.Country?.Code].filter(Boolean).join(', ') || place?.LocalizedName || '';

export function parseUkgResults(json: any, company: string, board: string) {
  if (!Array.isArray(json?.opportunities)) throw new Error('ukg: no opportunities in the search response');
  return json.opportunities.filter((o: any) => o.Id && o.Title).map((o: any) => {
    const location = [...new Set((o.Locations ?? []).map(placeText).filter(Boolean))].join(' · ');
    const postedAt = Date.parse(o.PostedDate);
    const description = String(o.BriefDescription ?? '').trim();
    return {
      title: String(o.Title).trim(),
      url: `${board}/OpportunityDetail?opportunityId=${o.Id}`,
      company,
      location: o.JobLocationType === 2 && !/remote/i.test(location) ? [location, 'Remote'].filter(Boolean).join(', ') : location,
      ...(Number.isNaN(postedAt) ? {} : { postedAt }),
      ...(description ? { description } : {}),
    };
  });
}

export default {
  id: 'ukg',
  detect(entry: any) {
    const url = boardUrl(entry);
    return url ? { url } : null;
  },
  async fetch(entry: any, ctx: any) {
    const board = boardUrl(entry);
    if (!board) throw new Error(`ukg: cannot derive the board URL for ${entry.name}`);
    const jobs = [];
    for (let page = 0; page < (entry.max_pages ?? MAX_PAGES); page++) {
      const json = await (ctx?.fetchJson ?? fetchJson)(`${board}/JobBoardView/LoadSearchResults`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          opportunitySearch: {
            Top: PAGE_SIZE, Skip: page * PAGE_SIZE, QueryString: '', Filters: [],
            OrderBy: [{ Value: 'postedDateDesc', PropertyName: 'PostedDate', Ascending: false }],
          },
        }),
      });
      jobs.push(...parseUkgResults(json, entry.name, board));
      if ((page + 1) * PAGE_SIZE >= (json.totalCount ?? 0)) break;
    }
    return jobs;
  },
};
