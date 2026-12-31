// src/company-name-extract.ts — engine implementation of the `extract` primitive for a company display name (Issue #667).
// ATS tenants store a slug ("ngc", "generalmotors") and often serve no structured company. The employer names itself in the
// description ("At Northrop Grumman, ...", "About General Motors", "Coinbase is a ..."). A phrase is accepted only when it is
// CONSISTENT with the stored slug (same letters, or its initials plus at most one letter), so a stray capitalized phrase can
// never become the company. Pure; no provider table; recipes may only select this primitive, never relax the check.

const WORD = String.raw`[A-Z][\p{L}\p{N}&'’-]*`;
const RUN = String.raw`${WORD}(?:\s+(?:${WORD}|of|and|&|the|de))*`;
const LEAD = new RegExp(String.raw`\b(?:At|About|Join|Welcome to)\s+(${RUN})`, "gu");
const IS_A = new RegExp(String.raw`(?:^|[.!?]\s+)(${RUN})\s+(?:is|are|was)\s+(?:a|an|the|one)\b`, "gu");
const TRAILING = /\b(?:team|teams|careers|family|today|and)\s*$/i;

const letters = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** True when `name` is the same company as the tenant slug: identical letters, a clear prefix, or initials (+ one letter). */
export function consistentWithSlug(name: string, slug: string): boolean {
  const n = letters(name), s = letters(slug);
  if (n.length < 2 || s.length < 2) return false;
  if (n === s) return true;
  // A name that merely STARTS with the slug is a company only when it adds a short suffix ("Wellington Management"); a long
  // tail is a division, team or product ("Abbott Cancer Diagnostics", "Carrier Carrier Global Corporation").
  if (n.length >= 4 && s.length >= 4 && ((n.startsWith(s) && n.length <= s.length + 12) || (s.startsWith(n) && s.length <= n.length + 12))) return true;
  const words = name.split(/\s+/).filter((w) => /^[\p{L}\p{N}]/u.test(w) && !/^(of|and|the|de|&)$/i.test(w));
  const initials = words.map((w) => letters(w)[0] ?? "").join("");
  return initials.length >= 2 && words.length <= 5 && s.startsWith(initials) && s.length - initials.length <= 1;
}

export function extractCompanyName(text: string | null | undefined, slug: string): { name: string; lead: string } | null {
  if (!text || !slug) return null;
  const body = text.replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ").slice(0, 8000);
  const found = new Map<string, { n: number; at: number }>();
  const take = (re: RegExp) => {
    for (const m of body.matchAll(re)) {
      let cand = m[1].replace(/[.,;:]+$/, "").trim();
      while (TRAILING.test(cand)) cand = cand.replace(TRAILING, "").trim();
      if (cand.length < 2 || cand.length > 60 || /['’]s\b/.test(cand) || !consistentWithSlug(cand, slug)) continue;
      const cur = found.get(cand);
      if (cur) cur.n++; else found.set(cand, { n: 1, at: m.index ?? 0 });
    }
  };
  take(LEAD);
  take(IS_A);
  if (found.size === 0) return null;
  const [name] = [...found.entries()].sort((a, b) => b[1].n - a[1].n || a[1].at - b[1].at)[0];
  return { name, lead: "description_phrase" };
}
