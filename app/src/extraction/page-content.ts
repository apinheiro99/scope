// The text and links of an HTML page without the furniture around it: each link is marked "[n]" in the text and
// listed with its absolute address. Ideas taken from crawl4ai (no code, weights or expressions copied).
// @ts-ignore -- plain JS module
import { decodeEntities } from "../../providers/_html-entities.mjs";
import { htmlToStructuredText } from "../description-text.ts";
import { jobIdentity } from "../posting-identity.ts";

export type PageDocument = { url: string; html: string };
export type PageLink = { url: string; text: string };
export type PageContent = { text: string; links: PageLink[] };

/** Whole class/id words of page furniture: "sidebar" and "cookie-banner" match, "downloads" and "has-sidebar" do not. */
export const NOISE_WORDS = ["sidebar", "cookie", "cookies", "consent", "advert", "advertisement", "ads", "promo", "newsletter", "breadcrumb", "breadcrumbs", "social", "share", "popup", "comments"];
export const NOISE_TAGS = ["aside", "iframe", "nav", "footer"];
/** Wrappers of the whole page, whatever their class (ASP.NET puts everything inside a form). */
const NEVER_NOISE = new Set(["html", "body", "main", "form"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const SOCIAL = /(^|\.)(facebook\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|pinterest\.com|linkedin\.com|whatsapp\.com|wa\.me|t\.me)$/i;

const TOKEN = /<!--[\s\S]*?-->|<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-z][a-z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
const ANCHOR = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;

export const isSocialLink = (url: URL): boolean => SOCIAL.test(url.hostname) && !jobIdentity(url.href);

function isNoise(tag: string, attributes: string): boolean {
  if (NEVER_NOISE.has(tag)) return false;
  if (NOISE_TAGS.includes(tag)) return true;
  const names = [...attributes.matchAll(/(?:^|\s)(?:class|id)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].flatMap((m) => (m[1] ?? m[2]).toLowerCase().split(/\s+/));
  return names.some((name) => NOISE_WORDS.includes(name.split(/[-_]/)[0]));
}

export function stripNoise(html: string): string {
  let kept = "";
  let from = 0;
  let skipping: { tag: string; depth: number; at: number } | null = null;
  for (const match of html.matchAll(TOKEN)) {
    const [token, rawTag, closing, name, attributes = ""] = match;
    const end = match.index + token.length;
    const tag = (name ?? "").toLowerCase();
    if (!tag) {
      // comments and script-like blocks
      if (!skipping) {
        kept += html.slice(from, match.index);
        from = end;
      }
    } else if (skipping) {
      if (tag === skipping.tag) skipping.depth += closing ? -1 : 1;
      if (skipping.depth === 0) {
        skipping = null;
        from = end;
      }
    } else if (!closing && isNoise(tag, attributes)) {
      kept += html.slice(from, match.index);
      if (VOID.has(tag) || attributes.endsWith("/")) from = end;
      else skipping = { tag, depth: 1, at: match.index };
    }
  }
  // an element that is never closed takes nothing with it
  return kept + html.slice(skipping ? skipping.at : from);
}

export function pageContent(documents: PageDocument[]): PageContent {
  const links: PageLink[] = [];
  const numbers = new Map<string, number>();
  const text = documents.map(({ url: base, html }) => {
    const marked = stripNoise(html).replace(ANCHOR, (_all, double: string | undefined, single: string | undefined, inner: string) => {
      const url = URL.parse(decodeEntities(double ?? single ?? ""), base);
      if (!url || !/^https?:$/.test(url.protocol) || isSocialLink(url)) return inner;
      url.hash = "";
      const label = htmlToStructuredText(inner);
      let n = numbers.get(url.href);
      if (!n) {
        n = links.push({ url: url.href, text: label });
        numbers.set(url.href, n);
      } else links[n - 1].text ||= label;
      return `${inner} [${n}]`;
    });
    // bullets and images leave lines with nothing to read
    return htmlToStructuredText(marked).replace(/^[ \t]*-?[ \t]*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  });
  return { text: text.filter(Boolean).join("\n\n"), links };
}
