// ADP Workforce Now: the public career centre's own anonymous JSON listing. Endpoint learned from
// kalil0321/ats-scrapers (MIT). The list has no description.
// @ts-ignore -- plain JS module
import { fetchJson } from './_http.mjs';

const HOST = 'https://workforcenow.adp.com';
const PAGE_SIZE = 20;
const MAX_PAGES = 100;

const boardOf = (entry: any): URLSearchParams | null => {
  let url: URL;
  try {
    url = new URL(entry.api || entry.careers_url || '');
  } catch {
    return null;
  }
  const cid = url.searchParams.get('cid');
  if (url.origin !== HOST || !url.pathname.endsWith('/recruitment/recruitment.html') || !cid) return null;
  return new URLSearchParams({ cid, ccId: url.searchParams.get('ccId') ?? '19000101_000001', lang: url.searchParams.get('lang') ?? 'en_US' });
};

export function parseAdpRequisitions(json: any, company: string, board: URLSearchParams) {
  if (!Array.isArray(json?.jobRequisitions)) throw new Error('adp: no jobRequisitions in the response');
  return json.jobRequisitions.flatMap((r: any) => {
    const id = (r.customFieldGroup?.stringFields ?? []).find((f: any) => f.nameCode?.codeValue === 'ExternalJobID')?.stringValue;
    if (!id || !r.requisitionTitle) return [];
    const places = (r.requisitionLocations ?? []).map((l: any) => String(l.nameCode?.shortName ?? '').trim()).filter(Boolean);
    const postedAt = Date.parse(r.postDate);
    return [{
      title: String(r.requisitionTitle).trim(),
      url: `${HOST}/mascsr/default/mdf/recruitment/recruitment.html?${board}&jobId=${id}`,
      company,
      location: [...new Set(places)].join(' · '),
      ...(Number.isNaN(postedAt) ? {} : { postedAt }),
    }];
  });
}

export default {
  id: 'adp',
  detect(entry: any) {
    const board = boardOf(entry);
    return board ? { url: `${HOST}/mascsr/default/mdf/recruitment/recruitment.html?${board}` } : null;
  },
  async fetch(entry: any, ctx: any) {
    const board = boardOf(entry);
    if (!board) throw new Error(`adp: cannot derive the career centre for ${entry.name}`);
    const jobs = new Map<string, any>();
    for (let page = 0; page < (entry.max_pages ?? MAX_PAGES); page++) {
      // $skip is 1-based here: $skip=1 starts at the first row.
      const url = `${HOST}/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions?${board}&$top=${PAGE_SIZE}&$skip=${page * PAGE_SIZE + 1}`;
      const json = await (ctx?.fetchJson ?? fetchJson)(url, { redirect: 'error' });
      const before = jobs.size;
      for (const job of parseAdpRequisitions(json, entry.name, board)) jobs.set(job.url, job);
      if (jobs.size === before || jobs.size >= (json.meta?.totalNumber ?? 0)) break;
    }
    return [...jobs.values()];
  },
};
