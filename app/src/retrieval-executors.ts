// src/retrieval-executors.ts — the stage executors of the retrieval ladder. Taiga SCOPE Story #449 / Task #461, ADR-0060.
// Read-only requests: no clicks, no form input, no cookies kept, no stealth, no CAPTCHA handling. Private and non-http(s)
// hosts are refused. Network and browser access are injected so tests run against a local server and fakes.
import { htmlToStructuredText } from "./description-text.ts";
import { rejectPrivateOrInvalid } from "./liveness/browser.mjs";
import { DEFAULT_USER_AGENT } from "./http/user-agent.mjs";
import { browserStageLaunchEnv, checkBrowserStage, type BrowserStage } from "./browser-stage-presence.ts";
import { hostBrowserSlots, type BrowserSlots } from "./browser-slots.ts";
import { jobIdentity } from "./posting-identity.ts";
import { extractPageFields } from "./retrieval-page-fields.ts";
import type { StageExecutor, StageResponse } from "./retrieval-ladder.ts";
import { retrievalIdKey, type RetrievedPageFields } from "./posting-identity-guard.ts";

const MAX_BODY_CHARS = 2_000_000;

const parseRetryAfter = (v: string | null): number | null => {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - Date.now()) / 1000)) : null;
};

const refused = (url: string): StageResponse | null => {
  const bad = rejectPrivateOrInvalid(url);
  return bad ? { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null } : null;
};

export interface HttpExecutorOptions {
  userAgent?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/** Stage `http`: one plain GET with the project's identifying User-Agent. */
export function httpExecutor(opts: HttpExecutorOptions): StageExecutor {
  const doFetch = opts.fetchImpl ?? fetch;
  return {
    stage: "http",
    applies: () => true,
    async run(url) {
      const blocked = refused(url);
      if (blocked) return blocked;
      try {
        const res = await doFetch(url, { redirect: "follow", signal: AbortSignal.timeout(opts.timeoutMs), headers: { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html,application/xhtml+xml" } });
        const html = (await res.text()).slice(0, MAX_BODY_CHARS);
        return {
          retrievalUrl: url, finalUrl: res.url || url, httpStatus: res.status, challenged: Boolean(res.headers.get("cf-mitigated")),
          page: extractPageFields(html), retryAfterSeconds: parseRetryAfter(res.headers.get("retry-after")),
        };
      } catch {
        return { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null };
      }
    },
  };
}

// --- stage `provider`: a known public JSON API for exactly one job ------------------------------------------------

interface ProviderApi {
  apiUrl: string;
  responseKind?: "json" | "html";
  /** True when the board slug is a guess (company page with `gh_jid`): a refusal is inconclusive, never "the job is gone". */
  guessed?: boolean;
  /** The company host a guessed board must publish its jobs on before its refusal may mean "the job is gone". */
  publishedOn?: { host: string; jobId: string };
  /** Further board tokens to try when the first guess is refused. */
  alternates?: string[];
  /** The board/site slug handed to `toPage` when it is not the identity key's own. */
  slug?: string;
  /**
   * Workday answers a closed requisition's single-job endpoint with 403 `S22 permission denied`. That is only taken as "gone"
   * when the tenant's own search no longer lists the requisition: the search endpoint and the requisition tokens to look for.
   */
  goneProbe?: { searchUrl: string; reqTokens: string[] };
  /** Maps the provider response to the guard's page fields and the job's public URL. JSON is the default; HTML is used only by public-page adapters such as LinkedIn. */
  toPage?: (json: Record<string, unknown>, slug: string) => { page: RetrievedPageFields | null; publicUrl: string | null };
  toPageHtml?: (html: string, slug: string) => { page: RetrievedPageFields | null; publicUrl: string | null };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const stripHtml = (s: string): string => htmlToStructuredText(s);

function pageFromJob(title: string | null, company: string | null, description: string, id: unknown, canonical: string | null): RetrievedPageFields {
  return {
    // The same schema.org shape a page's JSON-LD has, so the generic structured-data Strategy can be proven on an API answer.
    jobPosting: { "@type": "JobPosting", title, hiringOrganization: { name: company } },
    structured: true, identifier: id == null ? null : String(id), canonical, titles: title ? [title] : [], company, text: description.slice(0, 4000),
    textLength: description.length, descriptionLength: description.length, descriptionSource: "json-ld", description: description.slice(0, 20000),
  };
}

/** `greenhouse:<board>:<id>`, `lever:<site>:<uuid>` and `ashby:<board>:<uuid>` are proven by `jobIdentity`; the board/site slug is a company hint next to the payload's own company name (stored companies are often the slug). */
export function providerApiFor(url: string, storedCompany?: string | null): ProviderApi | null {
  let key = jobIdentity(url)?.key;
  if (!key) {
    // A company career page carrying `?gh_jid=<id>` (no ATS host): `gh_jid:<host>:<id>`, the board token is guessed below.
    try {
      const u = new URL(url);
      const jid = u.searchParams.get("gh_jid");
      if (jid && /^\d+$/.test(jid)) key = `gh_jid:${u.hostname.toLowerCase()}:${jid}`;
    } catch { /* not a URL */ }
  }
  if (!key) return null;
  const parts = key.split(":");
  const provider = parts[0];
  if (provider === "linkedin") {
    const id = parts[1];
    if (!id || !/^\d{6,}$/.test(id)) return null;
    const publicUrl = `https://www.linkedin.com/jobs/view/${id}`;
    return {
      apiUrl: publicUrl,
      responseKind: "html",
      slug: "linkedin",
      toPageHtml(html) {
        const parsed = extractPageFields(html);
        return {
          page: { ...parsed, identifier: parsed.identifier ?? id, canonical: parsed.canonical ?? publicUrl },
          publicUrl,
        };
      },
    };
  }
  const [, slug, id] = parts;
  if (provider === "adp") {
    const q = new URL(url).searchParams;
    const query = new URLSearchParams({ cid: q.get("cid") ?? "", ccId: q.get("ccId") ?? "", lang: q.get("lang") ?? "en_US" });
    return {
      apiUrl: `https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions/${id}?${query}`,
      toPage(json) {
        // An unknown requisition still answers 200, with empty lists and no title.
        const title = str(json.requisitionTitle);
        return { page: title ? pageFromJob(title, null, stripHtml(str(json.requisitionDescription) ?? ""), id, url) : null, publicUrl: url };
      },
    };
  }
  if (provider === "ukg") {
    return {
      apiUrl: url,
      responseKind: "html",
      toPageHtml(html) {
        // An unknown id and a markup change look alike (200 without the object), so neither is taken as "gone".
        const embedded = /new US\.Opportunity\.CandidateOpportunityDetail\((\{.*\})\);/.exec(html)?.[1];
        if (!embedded) throw new Error("ukg page has no opportunity");
        const job = JSON.parse(embedded) as Record<string, unknown>;
        return { page: pageFromJob(str(job.Title), null, stripHtml(str(job.Description) ?? ""), id, url), publicUrl: url };
      },
    };
  }
  if (provider === "dayforce") {
    return {
      apiUrl: url,
      responseKind: "html",
      toPageHtml(html, tenant) {
        const data = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
        const job = data ? (JSON.parse(data) as { props?: { pageProps?: { jobData?: Record<string, unknown> } } }).props?.pageProps?.jobData : undefined;
        if (!job) throw new Error("dayforce page has no job data");
        const content = (job.jobPostingContent ?? {}) as Record<string, unknown>;
        const text = stripHtml([content.jobDescriptionHeader, content.jobDescription, content.jobDescriptionFooter].map((part) => str(part) ?? "").join("\n"));
        return { page: pageFromJob(str(job.jobTitle), tenant, text, id, url), publicUrl: url };
      },
    };
  }
  if (provider === "greenhouse") {
    return {
      apiUrl: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}`,
      toPage(json, board) {
        const publicUrl = str(json.absolute_url);
        return { page: pageFromJob(str(json.title), [str(json.company_name), board].filter(Boolean).join(" "), stripHtml(str(json.content) ?? ""), json.id, publicUrl), publicUrl };
      },
    };
  }
  if (provider === "gh_jid") {
    // A company career page with `?gh_jid=<id>` embeds a Greenhouse board; the board token is, by far, the domain's own
    // label (agero.com -> agero). It is a guess: the guard still judges the answer, and a refusal falls through.
    const host = slug.replace(/^www\./, "");
    const domainLabel = host.split(".").filter((p) => p && !["com", "org", "net", "io", "co", "ai", "us", "uk"].includes(p))[0];
    // Stored companies are often the board token itself (toasttab.com is board "toast").
    const company = (storedCompany ?? "").trim().toLowerCase();
    const tokens = [...new Set([company, domainLabel].filter((t): t is string => Boolean(t) && /^[a-z0-9][a-z0-9-]{1,40}$/.test(t)))];
    const label = tokens[0];
    if (!label || !/^\d+$/.test(id)) return null;
    return {
      apiUrl: `https://boards-api.greenhouse.io/v1/boards/${label}/jobs/${id}`,
      alternates: tokens.slice(1).map((t) => `https://boards-api.greenhouse.io/v1/boards/${t}/jobs/${id}`),
      guessed: true,
      publishedOn: { host, jobId: id },
      slug: label,
      toPage(json, board) {
        const publicUrl = str(json.absolute_url);
        return { page: pageFromJob(str(json.title), [str(json.company_name), board].filter(Boolean).join(" "), stripHtml(str(json.content) ?? ""), json.id, publicUrl), publicUrl };
      },
    };
  }
  if (provider === "lever") {
    return {
      apiUrl: `https://api.lever.co/v0/postings/${slug}/${id}`,
      toPage(json, site) {
        const publicUrl = str(json.hostedUrl);
        // The opening text is only the first block: the responsibilities and qualifications live in `lists` and the closing
        // text in `additional`. Read all of them as one structured description.
        const lists = Array.isArray(json.lists) ? (json.lists as Record<string, unknown>[]) : [];
        const html = [
          str(json.description) ?? "",
          ...lists.map((l) => `<h3>${str(l.text) ?? ""}</h3><ul>${str(l.content) ?? ""}</ul>`),
          str(json.additional) ?? "",
        ].join("\n");
        const text = stripHtml(html) || str(json.descriptionPlain) || "";
        return { page: pageFromJob(str(json.text), site, text, json.id, publicUrl), publicUrl };
      },
    };
  }
  if (provider === "ashby") {
    // The public board API lists every job of the board: the requested job is the one whose own uuid matches, never a title match.
    return {
      apiUrl: `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
      toPage(json, board) {
        if (!Array.isArray(json.jobs)) throw new Error("ashby board payload has no jobs list");
        const job = (json.jobs as Record<string, unknown>[]).find((j) => str(j.id)?.toLowerCase() === id && j.isListed !== false);
        if (!job) return { page: null, publicUrl: null };
        const publicUrl = str(job.jobUrl);
        const description = str(job.descriptionPlain) ?? stripHtml(str(job.descriptionHtml) ?? "");
        return { page: pageFromJob(str(job.title), board, description, job.id, publicUrl), publicUrl };
      },
    };
  }
  if (provider === "workday") {
    // CXS single-job endpoint: https://<tenant>.<instance>.myworkdayjobs.com/[locale/]<site>/job/<path> -> /wday/cxs/<tenant>/<site>/job/<path>
    const m = /^https:\/\/([\w-]+\.wd[\w-]*\.myworkdayjobs\.com)\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)\/job\/([^?#]+)/.exec(url);
    if (!m) return null;
    const [, host, site, path] = m;
    const tenantName = host.split(".")[0];
    const last = decodeURIComponent(path.split("/").pop() ?? "");
    const req = last.includes("_") ? last.slice(last.lastIndexOf("_") + 1) : "";
    return {
      apiUrl: `https://${host}/wday/cxs/${tenantName}/${site}/job/${path}`,
      goneProbe: req ? { searchUrl: `https://${host}/wday/cxs/${tenantName}/${site}/jobs`, reqTokens: [...new Set([req, req.replace(/-\d+$/, "")])] } : undefined,
      toPage(json, tenant) {
        const info = (json.jobPostingInfo ?? {}) as Record<string, unknown>;
        const publicUrl = str(info.externalUrl);
        return { page: pageFromJob(str(info.title), tenant, stripHtml(str(info.jobDescription) ?? ""), info.jobReqId, publicUrl), publicUrl };
      },
    };
  }
  return null;
}

/**
 * The job's public URL is the final URL, except when the provider publishes the job on the company's own site under another URL form of the
 * SAME numeric id (a Greenhouse job whose `absolute_url` is `https://<company>/job?gh_jid=<id>`). The single-job endpoint was asked for exactly
 * that board and id and answered with that id, so the requested URL stays the final URL: the guard must not read the form change as another job.
 * A different id (or no id) in the answer keeps the public URL, so a real other-job answer is still caught.
 */
function finalUrlOf(requested: string, publicUrl: string | null, page: RetrievedPageFields | null): string {
  if (!publicUrl) return requested;
  const wanted = retrievalIdKey(requested);
  const found = retrievalIdKey(publicUrl);
  if (!wanted || !found || wanted === found) return publicUrl;
  const sameId = wanted.split(":").pop() === found.split(":").pop() && page?.identifier != null && page.identifier === wanted.split(":").pop();
  return sameId && wanted.startsWith("greenhouse:") && found.startsWith("gh_jid:") ? requested : publicUrl;
}

/**
 * True when one of the guessed boards publishes its jobs on `host` (so it IS that company's board) and no longer lists the job.
 * Without that ownership proof, or with an unreadable list, the refusal stays inconclusive.
 */
async function goneFromOwnBoard(jobUrls: string[], { host, jobId }: { host: string; jobId: string }, get: (url: string) => Promise<Response>): Promise<boolean> {
  for (const jobUrl of jobUrls) {
    const res = await get(jobUrl.slice(0, jobUrl.lastIndexOf("/")));
    if (!res.ok) continue;
    const { jobs } = (await res.json()) as { jobs: { id: number; absolute_url: string }[] };
    if (jobs.some((j) => new URL(j.absolute_url).hostname.toLowerCase().replace(/^www\./, "") === host)) return !jobs.some((j) => String(j.id) === jobId);
  }
  return false;
}

export function providerExecutor(opts: { timeoutMs: number; fetchImpl?: typeof fetch }): StageExecutor {
  const doFetch = opts.fetchImpl ?? fetch;
  return {
    stage: "provider",
    applies: (url, posting) => providerApiFor(url, posting?.company) !== null,
    async run(url, posting) {
      const api = providerApiFor(url, posting?.company)!;
      const slug = (api.slug ?? jobIdentity(url)?.key.split(":")[1]) ?? "";
      try {
        const accept = api.responseKind === "html" ? "text/html,application/xhtml+xml" : "application/json";
        const get = (u: string) => doFetch(u, { signal: AbortSignal.timeout(opts.timeoutMs), headers: { "user-agent": DEFAULT_USER_AGENT, accept } });
        let res = await get(api.apiUrl);
        for (const alt of api.alternates ?? []) {
          if (res.ok || res.status === 429) break;
          res = await get(alt);
        }
        if (res.status === 429) return { retrievalUrl: url, finalUrl: null, httpStatus: 429, challenged: Boolean(res.headers.get("cf-mitigated")), page: null, retryAfterSeconds: parseRetryAfter(res.headers.get("retry-after")) };
        // Workday: a closed requisition answers 403 S22; it is "gone" (404) only when the tenant's search no longer lists it.
        if (res.status === 403 && api.goneProbe) {
          const body = (await res.json().catch(() => null)) as { errorCode?: string } | null;
          if (body?.errorCode === "S22") {
            let listed = 0;
            for (const token of api.goneProbe.reqTokens) {
              const r = await doFetch(api.goneProbe.searchUrl, {
                method: "POST", signal: AbortSignal.timeout(opts.timeoutMs),
                headers: { "user-agent": DEFAULT_USER_AGENT, accept: "application/json", "content-type": "application/json" },
                body: JSON.stringify({ limit: 1, offset: 0, searchText: token, appliedFacets: {} }),
              });
              if (!r.ok) return { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null };
              listed += Number(((await r.json()) as { total?: number }).total ?? 0);
            }
            if (listed === 0) return { retrievalUrl: url, finalUrl: url, httpStatus: 404, page: null };
          }
          return { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null };
        }
        // A guessed board slug that is refused says nothing about the job, unless the board is proven to be this company's own.
        if (res.status === 404 && api.publishedOn && await goneFromOwnBoard([api.apiUrl, ...(api.alternates ?? [])], api.publishedOn, get)) return { retrievalUrl: url, finalUrl: url, httpStatus: 404, page: null };
        if (!res.ok && api.guessed) return { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null };
        if (!res.ok) return { retrievalUrl: url, finalUrl: url, httpStatus: res.status, page: null };
        const mapped = api.responseKind === "html"
          ? api.toPageHtml!(await res.text(), slug)
          : api.toPage!((await res.json()) as Record<string, unknown>, slug);
        const { page, publicUrl } = mapped;
        // A healthy answer that does not list the job: the posting is gone, no other job is accepted in its place.
        if (!page) return { retrievalUrl: url, finalUrl: url, httpStatus: 404, page: null };
        return { retrievalUrl: url, finalUrl: finalUrlOf(url, publicUrl, page), httpStatus: res.status, page };
      } catch {
        return { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null };
      }
    },
  };
}

// --- stages `firefox` / `webkit` -----------------------------------------------------------------------------------

export interface BrowserExecutorOptions {
  stage: BrowserStage;
  timeoutMs: number;
  /** Time given to client-side rendering after DOM ready. */
  hydrationWaitMs: number;
  /** Host-wide browser ceiling; defaults to the one shared by this process. */
  slots?: BrowserSlots;
  /** Tests inject a fake; production loads Playwright lazily. */
  launcher?: (stage: BrowserStage, env: Record<string, string>) => Promise<{
    open(url: string, timeoutMs: number, hydrationMs: number): Promise<{ status: number | null; finalUrl: string; html: string }>;
    close(): Promise<void>;
  }>;
}

async function playwrightLauncher(stage: BrowserStage, env: Record<string, string>) {
  Object.assign(process.env, env);
  const pw = await import("playwright");
  const browser = await pw[stage].launch({ headless: true });
  return {
    async open(url: string, timeoutMs: number, hydrationMs: number) {
      const context = await browser.newContext({ userAgent: DEFAULT_USER_AGENT });
      try {
        const page = await context.newPage();
        const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        await page.waitForTimeout(hydrationMs);
        const frames: { url: string; html: string }[] = [];
        for (const frame of page.frames()) {
          if (frame === page.mainFrame()) continue;
          const html = await frame.content().catch(() => "");
          if (html) frames.push({ url: frame.url(), html: html.slice(0, MAX_BODY_CHARS) });
        }
        return { status: response?.status() ?? null, finalUrl: page.url(), html: (await page.content()).slice(0, MAX_BODY_CHARS), frames };
      } finally {
        await context.close();
      }
    },
    close: () => browser.close(),
  };
}

export type RenderedPage = { status: number | null; finalUrl: string; html: string; frames: { url: string; html: string }[] };

/** One page through the first available browser stage, under the host's browser slots; null when none could load it. */
export async function renderPage(url: string, opts: { timeoutMs: number; hydrationWaitMs: number }): Promise<RenderedPage | null> {
  if (refused(url)) return null;
  for (const stage of ["firefox", "webkit"] as const) {
    if (!(await checkBrowserStage(stage)).available) continue;
    const page = await hostBrowserSlots.run(async () => {
      let session: Awaited<ReturnType<typeof playwrightLauncher>> | null = null;
      try {
        session = await playwrightLauncher(stage, browserStageLaunchEnv(stage));
        return await session.open(url, opts.timeoutMs, opts.hydrationWaitMs);
      } catch {
        return null;
      } finally {
        await session?.close().catch(() => undefined);
      }
    });
    if (page && !refused(page.finalUrl)) return page;
  }
  return null;
}

/** Stage `firefox` or `webkit`: headless, one page, DOM only. A missing browser is reported through `presence`. */
export function browserExecutor(opts: BrowserExecutorOptions): StageExecutor {
  const launch = opts.launcher ?? playwrightLauncher;
  const slots = opts.slots ?? hostBrowserSlots;
  return {
    stage: opts.stage,
    applies: () => true,
    presence: () => checkBrowserStage(opts.stage),
    async run(url) {
      const blocked = refused(url);
      if (blocked) return blocked;
      return slots.run(async () => {
        let session: Awaited<ReturnType<typeof launch>> | null = null;
        try {
          session = await launch(opts.stage, browserStageLaunchEnv(opts.stage));
          const r = await session.open(url, opts.timeoutMs, opts.hydrationWaitMs);
          return { retrievalUrl: url, finalUrl: r.finalUrl, httpStatus: r.status, page: extractPageFields(r.html) };
        } catch {
          return { retrievalUrl: url, finalUrl: null, httpStatus: null, failed: true, page: null };
        } finally {
          await session?.close().catch(() => undefined);
        }
      });
    },
  };
}
