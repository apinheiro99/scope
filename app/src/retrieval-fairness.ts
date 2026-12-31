// src/retrieval-fairness.ts — pure rules of throttled retry semantics (Taiga SCOPE Story #613 / Tasks #641, #642).
// No clock, no I/O, no database: the worker passes values in, so every rule is deterministic under test.

/** `base` seconds spread by +-`percent` using `random` in [0,1). Never below 1 s. */
export function jitteredSeconds(base: number, percent: number, random: () => number): number {
  if (percent <= 0) return Math.max(1, Math.round(base));
  const spread = (random() * 2 - 1) * (percent / 100);
  return Math.max(1, Math.round(base * (1 + spread)));
}

/**
 * Picks up to `limit` items round-robin across keys (boards), at most `cap` consecutive items of one key per round, keeping
 * the incoming order inside each key. A key with a thousand ready items cannot monopolise a batch while others wait.
 */
export function fairSelect<T>(items: readonly T[], limit: number, cap: number, keyOf: (item: T) => string): T[] {
  const queues = new Map<string, T[]>();
  for (const it of items) {
    const k = keyOf(it);
    (queues.get(k) ?? queues.set(k, []).get(k)!).push(it);
  }
  const out: T[] = [];
  const perRound = Math.max(1, cap);
  while (out.length < limit && [...queues.values()].some((q) => q.length > 0)) {
    for (const q of queues.values()) {
      for (let i = 0; i < perRound && q.length > 0 && out.length < limit; i++) out.push(q.shift()!);
    }
  }
  return out;
}
