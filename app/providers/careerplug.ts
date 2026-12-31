// CareerPlug (<account>.careerplug.com): the public HTML job list. Endpoint learned from kalil0321/ats-scrapers (MIT).
// The list has no date or description; the job page publishes JSON-LD, which retrieval reads.
// @ts-ignore -- plain JS module
import { fetchText } from './_http.mjs';
// @ts-ignore -- plain JS module
import { decodeEntities } from './_html-entities.mjs';

const HOST_RE = /^https:\/\/([a-z0-9][a-z0-9-]*)\.careerplug\.com(?:[/?#]|$)/i;
const MAX_PAGES = 40;

const boardOrigin = (entry: any): string | null => {
  const account = HOST_RE.exec(entry.api || entry.careers_url || '')?.[1].toLowerCase();
  return account && account !== 'www' ? `https://${account}.careerplug.com` : null;
};

const text = (html: string): string => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

export function parseCareerPlugList(html: string, company: string, origin: string) {
  return [...html.matchAll(/<a [^>]*href="\/jobs\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)].flatMap(([, id, body]) => {
    const title = text(/<span class="name">([\s\S]*?)<\/span>/.exec(body)?.[1] ?? '');
    if (!title) return [];
    const location = text(/Location:<\/span>([\s\S]*?)<\/div>/.exec(body)?.[1] ?? '');
    return [{ title, url: `${origin}/jobs/${id}`, company, location }];
  });
}

export default {
  id: 'careerplug',
  detect(entry: any) {
    const origin = boardOrigin(entry);
    return origin ? { url: `${origin}/jobs` } : null;
  },
  async fetch(entry: any, ctx: any) {
    const origin = boardOrigin(entry);
    if (!origin) throw new Error(`careerplug: cannot derive the board URL for ${entry.name}`);
    const jobs = new Map<string, any>();
    for (let page = 1; page <= (entry.max_pages ?? MAX_PAGES); page++) {
      // A list with a single job redirects to it, on the same host.
      const html = await (ctx?.fetchText ?? fetchText)(`${origin}/jobs?page=${page}`);
      const before = jobs.size;
      for (const job of parseCareerPlugList(html, entry.name, origin)) jobs.set(job.url, job);
      if (jobs.size === before || !/rel="next"/.test(html)) break;
    }
    return [...jobs.values()];
  },
};
