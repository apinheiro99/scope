// Types for the egress-guard exports of src/liveness/browser.mjs (kept untyped on purpose: shared by .mjs callers).
// Only the guard functions and the context options are declared; the Playwright-driven exports are reached through untyped dynamic imports.
export interface UrlGuardRejection {
  code: "invalid_url" | "unsupported_protocol" | "blocked_host";
  reason: string;
}
/** null when the URL is safe to fetch, otherwise the stable code + human reason. */
export function rejectPrivateOrInvalid(url: string): UrlGuardRejection | null;
/** Resolves DNS and throws when any address is private. */
export function validateUrlSecurity(urlString: string): Promise<void>;
/** Realistic UA and locale for headless contexts. */
export const LIVENESS_CONTEXT_OPTIONS: { userAgent: string; locale: string };
