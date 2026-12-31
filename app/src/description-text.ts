// src/description-text.ts — turns the HTML of a job description into text that keeps the structure of the page.
// Taiga SCOPE Story #453 (reported by the PO: "the description is all together"). Pure, no I/O.
//
// The posting page shows the stored description as plain text with its line breaks kept, so structure must live in the
// text itself: paragraphs are separated by a blank line, list items start with "- ", headings stand on their own line.
// No HTML is stored or rendered, so there is nothing to sanitize and no script can ride along.
const NAMED: [RegExp, string][] = [
  [/&nbsp;|&#160;/gi, " "], [/&amp;/gi, "&"], [/&lt;/gi, "<"], [/&gt;/gi, ">"], [/&quot;/gi, '"'], [/&#0?39;|&apos;/gi, "'"],
  [/&ndash;/gi, "–"], [/&mdash;/gi, "—"], [/&bull;/gi, "•"], [/&rsquo;|&lsquo;/gi, "'"], [/&rdquo;|&ldquo;/gi, '"'],
];
const decodeEntities = (s: string): string =>
  NAMED.reduce((acc, [re, to]) => acc.replace(re, to), s)
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)));

const TAG = /<\/?[a-z][a-z0-9]*(\s[^>]*)?\/?>/i;

/** True when the text still carries markup (real tags, or tags that were entity-encoded). */
export function looksLikeHtml(text: string): boolean {
  return TAG.test(text) || /&lt;\/?[a-z][a-z0-9]*(\s[^&]*)?&gt;/i.test(text);
}

export function htmlToStructuredText(input: string): string {
  // JSON-LD descriptions are often HTML that was escaped once more: decode entity-encoded tags before reading structure.
  let html = input;
  if (!TAG.test(html) && /&lt;\/?[a-z]/i.test(html)) html = html.replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"');
  html = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<h[1-6][^>]*>/gi, "\n\n").replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ").replace(/<\/li>/gi, "")
    .replace(/<\/?(ul|ol)[^>]*>/gi, "\n")
    .replace(/<\/?(p|div|section|article|tr|table|blockquote)[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(html)
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
