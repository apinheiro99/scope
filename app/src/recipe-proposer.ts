// src/recipe-proposer.ts — Taiga SCOPE Task #663: blind, provider-agnostic draft-recipe proposal from raw evidence only.
// Input is what production has: the page text of samples labelled live or gone. It carries no provider knowledge, no selectors
// and no rules; it finds the phrases that distinguish gone pages from live ones and emits a DRAFT of closed-primitive steps.
// Pure: no fetch, no database. The draft still has to pass the normal lifecycle (canary → strict promotion).
import type { RecipeSpec, RecipeStep } from "./provider-recipe.ts";

export interface ProposalSample { label: "live" | "gone"; text: string }
export interface Proposal { spec: RecipeSpec | null; reason: string; coverage: number; phrases: string[] }

const MIN_PHRASE_CHARS = 14;
const MIN_PHRASE_WORDS = 4; // three-word shingles are fragments of navigation, not statements
const MAX_PHRASE_WORDS = 7;
const MAX_STEPS = 3;

/** Visible text of a captured HTML document (or already-plain text): lower-cased, tags/scripts removed, whitespace collapsed. */
export function visibleText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&quot;|&#34;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim().toLowerCase();
}

function shingles(text: string): Set<string> {
  const words = text.split(/[^\p{L}\p{N}'’]+/u).filter(Boolean);
  const out = new Set<string>();
  for (let n = MIN_PHRASE_WORDS; n <= MAX_PHRASE_WORDS; n++) for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(" "));
  return out;
}

export function proposeRecipe(provider: string, samples: ProposalSample[], opts: { minGone?: number; minLive?: number } = {}): Proposal {
  const gone = samples.filter((s) => s.label === "gone").map((s) => shingles(visibleText(s.text)));
  const live = samples.filter((s) => s.label === "live").map((s) => shingles(visibleText(s.text)));
  const minGone = opts.minGone ?? 3, minLive = opts.minLive ?? 3;
  if (gone.length < minGone || live.length < minLive) return { spec: null, reason: `insufficient_evidence: gone ${gone.length}/${minGone}, live ${live.length}/${minLive}`, coverage: 0, phrases: [] };

  // Phrases shown by at least one gone page and by NO live page; prefer the ones that cover the most gone pages, then the shortest.
  const liveAll = new Set<string>();
  for (const s of live) for (const p of s) liveAll.add(p);
  const covers = new Map<string, Set<number>>();
  gone.forEach((s, i) => { for (const p of s) if (!liveAll.has(p) && p.length >= MIN_PHRASE_CHARS) (covers.get(p) ?? covers.set(p, new Set()).get(p)!).add(i); });

  const chosen: string[] = [];
  const covered = new Set<number>();
  while (chosen.length < MAX_STEPS && covered.size < gone.length) {
    let best: string | null = null, bestGain = 0;
    for (const [p, idx] of covers) {
      let gain = 0; for (const i of idx) if (!covered.has(i)) gain++;
      if (gain > bestGain || (gain === bestGain && best !== null && gain > 0 && p.length < best.length)) { best = p; bestGain = gain; }
    }
    if (!best || bestGain < 2 && gone.length > 2) break;
    chosen.push(best);
    for (const i of covers.get(best)!) covered.add(i);
  }
  const coverage = covered.size / gone.length;
  if (chosen.length === 0 || coverage < 0.6) return { spec: null, reason: `no_distinguishing_phrase: coverage ${coverage.toFixed(2)}`, coverage, phrases: chosen };
  const steps: RecipeStep[] = chosen.map((contains) => ({ op: "signal", name: "expired_text", contains }));
  return { spec: { schemaVersion: 1, provider, steps }, reason: "proposed", coverage, phrases: chosen };
}
