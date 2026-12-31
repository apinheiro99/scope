// Reads one company career page that no known job system covers: robots.txt, then one plain request, then the real
// browser. One listing page only; each job page is read later by the retrieval ladder, one per job.
import { pageContent, type PageContent } from "../extraction/page-content.ts";
import { DEFAULT_USER_AGENT } from "../http/user-agent.mjs";
import { rejectPrivateOrInvalid } from "../liveness/browser.mjs";
import { renderPage, type RenderedPage } from "../retrieval-executors.ts";
import { pickJobLinks, type JobLink } from "./job-links.ts";
import { robotsAllows } from "./robots.ts";

const TIMEOUT_MS = 30_000;
const HYDRATION_MS = 3_000;
/** The page answers but not to us, or not now: no browser retry, no AI. */
const LEAVE_ALONE = [404, 410, 429];

export interface ReadDeps {
  fetchImpl?: typeof fetch;
  render?: (url: string) => Promise<RenderedPage | null>;
}
/** `page` is what could be seen of a site no opening was found on: it goes to the AI queue. */
export type CareerSiteRead = { jobs: JobLink[]; via: "http" | "browser" | "none"; page?: PageContent };

export async function readCareerSite(careersUrl: string, deps: ReadDeps = {}): Promise<CareerSiteRead> {
  const bad = rejectPrivateOrInvalid(careersUrl);
  if (bad) throw new Error(`career-site: ${bad.reason}`);
  const get = (url: string) => (deps.fetchImpl ?? fetch)(url, { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "user-agent": DEFAULT_USER_AGENT } });
  const render = deps.render ?? ((url: string) => renderPage(url, { timeoutMs: TIMEOUT_MS, hydrationWaitMs: HYDRATION_MS }));

  // RFC 9309: a missing robots.txt (4xx) allows everything; one that cannot be read allows nothing.
  const robots = new Map<string, string | null>();
  const allowed = async (target: string): Promise<boolean> => {
    const url = new URL(target);
    if (!robots.has(url.origin)) {
      const res = await get(`${url.origin}/robots.txt`).catch(() => null);
      robots.set(url.origin, res?.ok ? await res.text() : res && res.status < 500 ? "" : null);
    }
    const text = robots.get(url.origin);
    return text != null && robotsAllows(text, url);
  };
  const mustAllow = async (url: string) => {
    if (!(await allowed(url))) throw new Error(`career-site: robots.txt does not allow reading ${url}`);
  };
  // job pages on the same site are read later: the closed ones never get that far
  const openJobs = async (jobs: JobLink[], pageUrl: string) => {
    const origin = new URL(pageUrl).origin;
    const open: JobLink[] = [];
    for (const job of jobs) if (new URL(job.url).origin !== origin || (await allowed(job.url))) open.push(job);
    return open;
  };

  await mustAllow(careersUrl);
  let seen: PageContent = { text: "", links: [] };
  const res = await get(careersUrl).catch(() => null);
  if (res && LEAVE_ALONE.includes(res.status)) throw new Error(`career-site: HTTP ${res.status} from ${careersUrl}`);
  if (res?.ok) {
    const pageUrl = res.url || careersUrl;
    await mustAllow(pageUrl);
    seen = pageContent([{ url: pageUrl, html: await res.text() }]);
    const jobs = pickJobLinks(seen.links, pageUrl);
    if (jobs.length) return { jobs: await openJobs(jobs, pageUrl), via: "http" };
  }

  const rendered = await render(careersUrl);
  if (rendered && (rendered.status ?? 200) < 400) {
    await mustAllow(rendered.finalUrl);
    // frames too: many company pages embed their job list
    seen = pageContent([{ url: rendered.finalUrl, html: rendered.html }, ...rendered.frames]);
    const jobs = pickJobLinks(seen.links, rendered.finalUrl);
    if (jobs.length) return { jobs: await openJobs(jobs, rendered.finalUrl), via: "browser" };
  }
  return { jobs: [], via: "none", page: seen };
}
