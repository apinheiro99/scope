// Taleo Business Edition (*.tbe.taleo.net): the public HTML job list, ten rows per page; the pager needs the cookie the
// first page sets. Endpoint learned from kalil0321/ats-scrapers (MIT). No date or description in the list.
// @ts-ignore -- plain JS module
import { fetchResponse } from './_http.mjs';
// @ts-ignore -- plain JS module
import { decodeEntities } from './_html-entities.mjs';

const BOARD_RE = /^https:\/\/[a-z0-9]+\.tbe\.taleo\.net\/[a-z0-9]+\/ats\/careers\/v2\/searchResults\?/i;
const JOB_RE = /^(https:\/\/[a-z0-9]+\.tbe\.taleo\.net\/[a-z0-9]+\/ats\/careers\/v2\/)viewRequisition\?/i;
const MAX_PAGES = 50;

const boardUrl = (entry: any): string | null => {
  const url = entry.api || entry.careers_url || '';
  if (BOARD_RE.test(url)) return url;
  // A job link names its board: same path, same `org` and career website section (`cws`).
  const root = JOB_RE.exec(url)?.[1];
  const query = root ? new URL(url).searchParams : null;
  const org = query?.get('org'), cws = query?.get('cws');
  return org && cws ? `${root}searchResults?${new URLSearchParams({ org, cws })}` : null;
};

const text = (html: string): string => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Each tenant chooses the list columns; only the sort picker names them, in order (the title first), and only on page one.
const locationColumn = (html: string): number => {
  const picker = /<select[^>]*orderbyPicker[^>]*>([\s\S]*?)<\/select>/.exec(html)?.[1] ?? '';
  const labels = [...picker.matchAll(/<option[^>]*>([\s\S]*?)<\/option>/g)].map((o) => text(o[1]));
  return labels.slice(1).findIndex((label) => /location/i.test(label));
};

export function parseTaleoList(html: string, company: string, column = locationColumn(html)) {
  const jobs = [];
  const rows = html.matchAll(/class="oracletaleocwsv2-head-title"><a href="([^"]+)" class="viewJobLink">([\s\S]*?)<\/a><\/h4>([\s\S]*?)<\/div>\s*<!--\/\.accordion-head-info/g);
  for (const [, href, title, cells] of rows) {
    const columns = [...cells.matchAll(/<div[^>]*>([\s\S]*?)<\/div>/g)];
    jobs.push({ title: text(title), url: decodeEntities(href), company, location: text(columns[column]?.[1] ?? '') });
  }
  return jobs;
}

export default {
  id: 'taleo',
  detect(entry: any) {
    const url = boardUrl(entry);
    return url ? { url } : null;
  },
  async fetch(entry: any, ctx: any) {
    let url = boardUrl(entry);
    if (!url) throw new Error(`taleo: cannot derive the board URL for ${entry.name}`);
    const request = ctx?.fetchResponse ?? fetchResponse;
    const jobs = new Map<string, any>();
    let cookie = '';
    let column: number | undefined;
    for (let page = 0; url && page < (entry.max_pages ?? MAX_PAGES); page++) {
      const res = await request(url, { redirect: 'error', headers: cookie ? { cookie } : {} });
      cookie ||= res.headers.getSetCookie().map((c: string) => c.split(';')[0]).join('; ');
      const html = await res.text();
      const before = jobs.size;
      column ??= locationColumn(html);
      for (const job of parseTaleoList(html, entry.name, column)) jobs.set(job.url, job);
      const next: string | undefined = /href="([^"]+)" class="jscroll-next"/.exec(html)?.[1];
      url = next && jobs.size > before ? new URL(decodeEntities(next), url).href : null;
    }
    return [...jobs.values()];
  },
};
