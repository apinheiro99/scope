// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/recipe-metrics.ts — Taiga SCOPE Task #662: how each recipe version is doing in real runs, read from the evidence the
// ladder already persists (retrieval_retries.evidence.ladder and liveness_events.evidence). Read-only; nothing is derived
// from logs. A recipe that stops matching shows up as a growing selector_missing / unknown share (drift).
import type { DbDriver } from "./db/driver.ts";

export interface RecipeMetric {
  recipeId: number;
  version: number;
  total: number;
  byDiagnosis: Record<string, number>;
  /** ok + expired readings over total: the share of reads the recipe understood. */
  understoodRate: number;
}

const UNDERSTOOD = new Set(["ok", "expired"]);

export async function recipeMetrics(db: DbDriver): Promise<RecipeMetric[]> {
  type EvidenceRow = { evidence: string | Record<string, unknown> };
  const [retryRows, livenessRows] = await Promise.all([
    db.query<EvidenceRow>("SELECT evidence FROM retrieval_retries WHERE evidence IS NOT NULL"),
    db.query<EvidenceRow>("SELECT evidence FROM liveness_events WHERE evidence IS NOT NULL"),
  ]);
  const parse = (value: EvidenceRow["evidence"]): any => typeof value === "string" ? JSON.parse(value) : value;
  const rows: { rid: number; v: number; d: string | null }[] = [];
  for (const r of retryRows) {
    const e = parse(r.evidence);
    const recipe = e?.ladder?.recipe;
    if (recipe?.id != null) rows.push({ rid: Number(recipe.id), v: Number(recipe.version), d: e?.ladder?.diagnosis ?? null });
  }
  for (const r of livenessRows) {
    const e = parse(r.evidence);
    const recipe = e?.recipe;
    if (recipe?.id != null) rows.push({ rid: Number(recipe.id), v: Number(recipe.version), d: e?.diagnosis ?? null });
  }
  const by = new Map<string, RecipeMetric>();
  for (const r of rows) {
    const key = `${r.rid}:${r.v}`;
    const m = by.get(key) ?? { recipeId: r.rid, version: r.v, total: 0, byDiagnosis: {}, understoodRate: 0 };
    const d = r.d ?? "unknown";
    m.byDiagnosis[d] = (m.byDiagnosis[d] ?? 0) + 1;
    m.total += 1;
    by.set(key, m);
  }
  for (const m of by.values()) {
    const ok = Object.entries(m.byDiagnosis).filter(([d]) => UNDERSTOOD.has(d)).reduce((a, [, n]) => a + n, 0);
    m.understoodRate = m.total === 0 ? 0 : Math.round((ok / m.total) * 1000) / 1000;
  }
  return [...by.values()].sort((a, b) => a.recipeId - b.recipeId || a.version - b.version);
}
