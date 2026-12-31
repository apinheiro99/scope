// Shared hover state for a clickable row inside a card (Automation Status
// items, Health issue rows). Never re-type this string on a new row.
export const DASH_ROW_HOVER_CLASS = "hover:bg-dash-primary-bg/60";

// The four states a <Hero tone=…> can render — same vocabulary as
// lib/status-canon.ts's CanonicalSeverity ("critical"→"error",
// "healthy"→"ok") via overallHealthState()'s worst-state
// pick (Critical > Attention > Unknown > Healthy, status-canon's
// worstSeverity). Unknown gets its own blue look — it is not folded into
// "attention" (Taiga #520): "no evidence" is not the same claim as "known
// degraded".
export type HeroTone = "ok" | "attention" | "error" | "unknown";

// System-status color, keyed by tone — text-only (no glow/shadow), for the
// dynamic status line <Hero tone=…> renders next to the SCOPE wordmark.
// Extend this, never a locally hardcoded color, if a new tone is added.
export const HERO_STATUS_COLOR_VAR: Record<HeroTone, string> = {
  ok: "var(--ok)",
  attention: "var(--attention)",
  error: "var(--error)",
  unknown: "var(--unknown)",
};

// Same tone keys, as a CSS drop-shadow() filter — the SCOPE wordmark's own
// glow, recolored per tone (as opposed to a glow baked into the art itself).
export const HERO_STATUS_GLOW_FILTER: Record<HeroTone, string> = {
  ok: "drop-shadow(0 0 22px var(--ok-glow))",
  attention: "drop-shadow(0 0 22px var(--attention-glow))",
  error: "drop-shadow(0 0 22px var(--error-glow))",
  unknown: "drop-shadow(0 0 22px var(--unknown-glow))",
};
