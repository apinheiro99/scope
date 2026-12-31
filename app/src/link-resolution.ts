// src/link-resolution.ts — link resolution, the first duty of Posting Enrichment (ADR-0043 arrow A4).
// Taiga SCOPE Story #194 / Task #221 (Epic #186), ADR-0047.
//
// Moved UNCHANGED from the generic Gmail extraction adapter (`resolveCanonical`, Story #193): the HTTP
// behavior is the legacy one, bug-compatible (Issue #178 opaque tracking links stay unrecognized, Issue
// #182 per-email captcha payloads stay distinct). What is new is the CLASSIFICATION of the result, because
// the rule of this stage is that a blocked answer never proves identity:
//   - `resolved`   a page answered; its final URL is evidence of the posting;
//   - `blocked`    HTTP 401/403/429, a login wall or a captcha page answered instead of the posting; the
//                  URL says nothing about which posting this is, and a retry may succeed;
//   - `unresolved` the request itself failed (timeout, DNS); legacy rejects the candidate.
import { jobIdentity } from "./posting-identity.ts";

export type ResolutionClass = "resolved" | "blocked" | "unresolved";

const LOGIN_WALL_HINTS = ["ssr-login", "/uas/login", "/login", "/authwall", "/signin"];
const CAPTCHA_HINT = /captcha/i;
const BLOCKING_HTTP_STATUS = new Set([401, 403, 429]);

export type LinkResolver = (url: string, timeoutMs: number) => Promise<[string, string]>;

/**
 * True for a posting URL of a board that answers a login wall, 403 or 429 to an anonymous request while the
 * URL itself already names the posting: requesting it proves nothing and only feeds the retry loop.
 */
export function urlAlreadyIdentifiesPosting(url: string): boolean {
  const key = jobIdentity(url)?.key ?? "";
  if (key.startsWith("linkedin:") || key.startsWith("glassdoor:")) return true;
  try {
    const u = new URL(url);
    return /(^|\.)jobleads\.com$/.test(u.hostname) && /^\/[a-z]{2}\/job\/./.test(u.pathname);
  } catch {
    return false;
  }
}

export const resolveCanonical: LinkResolver = async (url, timeoutMs) => {
  // The URL is kept exactly as received, so it still equals the canonical form already stored.
  if (urlAlreadyIdentifiesPosting(url)) return [url, "skipped:url_identity"];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let resp = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (resp.status >= 400 || resp.status === 405) {
      resp = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": "Mozilla/5.0" },
      });
    }
    const finalUrl = resp.url;
    const lowFinal = finalUrl.toLowerCase();
    const lowOrig = url.toLowerCase();
    if (
      LOGIN_WALL_HINTS.some((hint) => lowFinal.includes(hint)) &&
      !LOGIN_WALL_HINTS.some((hint) => lowOrig.includes(hint))
    ) {
      return [url, `http_${resp.status}_loginwall_kept_raw`];
    }
    return [finalUrl, `http_${resp.status}`];
  } catch (e: any) {
    return [url, `unresolved:${e.name ?? "Error"}`];
  } finally {
    clearTimeout(timer);
  }
};

/** Classifies a resolver answer. Pure: the same (status, url) pair always gives the same class. */
export function classifyResolution(finalUrl: string, status: string): ResolutionClass {
  if (status.startsWith("unresolved")) return "unresolved";
  if (status.endsWith("_loginwall_kept_raw")) return "blocked";
  const m = status.match(/^http_(\d{3})/);
  if (m && BLOCKING_HTTP_STATUS.has(Number(m[1]))) return "blocked";
  if (CAPTCHA_HINT.test(finalUrl)) return "blocked";
  return "resolved";
}
