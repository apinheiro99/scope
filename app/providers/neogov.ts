// NEOGOV (governmentjobs.com): the agency's public RSS feed, with description, location and dates; one request.
// Endpoint learned from kalil0321/ats-scrapers (MIT).
// @ts-ignore -- plain JS module
import { fetchText } from './_http.mjs';
// @ts-ignore -- plain JS module
import { decodeEntities } from './_html-entities.mjs';
import { htmlToStructuredText } from '../src/description-text.ts';

// The careers page, or the endpoint detect() returns for it (stored as the source `api`).
const BOARD_RE = /^https:\/\/www\.governmentjobs\.com\/(?:careers\/|SearchEngine\/JobsFeed\?agency=)([a-z0-9_-]+)/i;

const agencyOf = (entry: any): string | null => BOARD_RE.exec(entry.api || entry.careers_url || '')?.[1].toLowerCase() ?? null;

const tag = (item: string, name: string): string => {
  const raw = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(item)?.[1] ?? '';
  return decodeEntities(raw.replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim();
};

export function parseNeogovFeed(xml: string, company: string) {
  if (!xml.includes('<rss')) throw new Error('neogov: the agency feed is not RSS');
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].flatMap(([, item]) => {
    const title = tag(item, 'title');
    const url = tag(item, 'link');
    if (!title || !url) return [];
    const postedAt = Date.parse(tag(item, 'pubDate'));
    const description = htmlToStructuredText(tag(item, 'description')).trim();
    return [{
      title,
      url,
      company,
      location: tag(item, 'joblisting:location'),
      ...(Number.isNaN(postedAt) ? {} : { postedAt }),
      ...(description ? { description } : {}),
    }];
  });
}

export default {
  id: 'neogov',
  detect(entry: any) {
    const agency = agencyOf(entry);
    return agency ? { url: `https://www.governmentjobs.com/SearchEngine/JobsFeed?agency=${agency}` } : null;
  },
  async fetch(entry: any, ctx: any) {
    const agency = agencyOf(entry);
    if (!agency) throw new Error(`neogov: cannot derive the agency for ${entry.name}`);
    const url = `https://www.governmentjobs.com/SearchEngine/JobsFeed?agency=${agency}`;
    return parseNeogovFeed(await (ctx?.fetchText ?? fetchText)(url, { redirect: 'error' }), entry.name);
  },
};
