// Company career pages with no known job system (registry sources marked `unsupported`). Never picked by detect():
// only the registry assigns it. A site with no opening it can recognise is reported through ctx.onUnread.
import { readCareerSite } from '../src/career-site/read.ts';

export default {
  id: 'career-site',
  detect: () => null,
  async fetch(entry: any, ctx?: any) {
    const read = await readCareerSite(entry.api || entry.careers_url);
    if (read.page) ctx?.onUnread?.(read.page);
    return read.jobs.map((job) => ({ ...job, company: entry.name, location: '' }));
  },
};
