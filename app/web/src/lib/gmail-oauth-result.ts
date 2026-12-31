// What the Health page and the renewal modal tell the user about the Gmail renewal
// (Story #43, ADR-0042). Codes are the API's own vocabulary (the Gmail failure classes
// plus the flow reasons), never a parallel list. Wording is for a person, not a protocol:
// no "authorization code", "PKCE", "redirect" or "mismatch".

export type OAuthResultView = { tone: "success" | "warning" | "error"; title: string; body: string };

export const OAUTH_RESULT_OK = "ok";
export const OAUTH_RESULT_STORED_UNVERIFIED = "stored_unverified";

const MESSAGES: Record<string, OAuthResultView> = {
  [OAUTH_RESULT_OK]: { tone: "success", title: "Email access renewed", body: "Google accepted the new permission and SCOPE checked that it works. The next scheduled email run will confirm it end to end." },
  [OAUTH_RESULT_STORED_UNVERIFIED]: { tone: "warning", title: "Access renewed, but not checked yet", body: "The new permission was saved, but the check right after it failed. The next scheduled run will show whether it works." },
  invalid_callback: { tone: "error", title: "That is not the address Google sent you to", body: "Copy the full address from the browser's address bar right after you allowed access. It starts with http://localhost and is long. Nothing was changed; paste it again." },
  consent_denied: { tone: "error", title: "Access was not allowed", body: "Google did not receive your permission, so nothing changed. Start again and choose Allow." },
  state_invalid: { tone: "error", title: "This renewal was already used or did not start here", body: "Nothing changed. Start again from this window." },
  state_expired: { tone: "error", title: "The renewal took too long", body: "The request expired before the address was pasted. Nothing changed. Start again." },
  missing_code: { tone: "error", title: "The address does not include Google's approval", body: "Make sure you allowed access before copying the address. Nothing changed. Start again." },
  no_refresh_token: { tone: "error", title: "Google did not keep SCOPE connected", body: "The previous access was kept. Start again and accept every permission Google asks for." },
  client_not_configured: { tone: "error", title: "Google access is not set up for this installation", body: "A one-time setup of the Google client is needed first. See docs/ARCHITECTURE.md#operations-and-runtime." },
  auth_invalid_grant: { tone: "error", title: "Google did not accept this approval", body: "It was already used or has expired. Nothing changed. Start again." },
  auth_invalid_client: { tone: "error", title: "Google does not recognize this installation's Google client", body: "Renewing again will not help until the Google client setup is fixed." },
  auth_other: { tone: "error", title: "Google refused the request", body: "Google answered with an error. Nothing changed. Start again, or check the Google client setup." },
  local_dependency: { tone: "error", title: "SCOPE could not save the new access", body: "SCOPE's secure storage or database failed. Nothing was saved. Check the API logs, then start again." },
  network: { tone: "error", title: "Could not reach Google", body: "The connection to Google failed. Nothing changed. Try again in a moment." },
  network_dns: { tone: "error", title: "Could not reach Google", body: "Google's address could not be found. Nothing changed. Try again in a moment." },
  timeout: { tone: "error", title: "Google did not answer in time", body: "Nothing changed. Try again in a moment." },
};

const FALLBACK: OAuthResultView = { tone: "error", title: "Email access was not renewed", body: "Something unexpected happened. Nothing was changed. Start again." };

export function describeOAuthResult(code: string | null | undefined): OAuthResultView | null {
  if (!code) return null;
  return MESSAGES[code] ?? FALLBACK;
}

export type OAuthOutcome = { ok?: boolean; stored?: boolean; verified?: boolean; reason?: string; failureClass?: string };

/** The single code for an outcome returned by the API (null = the API itself could not be reached). */
export function outcomeCode(outcome: OAuthOutcome | null): string {
  if (!outcome) return "local_dependency";
  if (outcome.ok && outcome.verified) return OAUTH_RESULT_OK;
  if (outcome.stored && !outcome.verified) return OAUTH_RESULT_STORED_UNVERIFIED;
  return outcome.reason ?? outcome.failureClass ?? "unknown";
}

/** A failure that consumed the authorization: the user needs a fresh Google link. A mistaken paste does not. */
export function needsFreshLink(code: string): boolean {
  return code !== "invalid_callback";
}

/** Quick, friendly check before sending. The server is authoritative. Returns a message, or null when it looks plausible. */
export function quickCheckAddress(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (!/^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])/i.test(t)) return "This does not look like the address Google sent you to. It should start with http://localhost.";
  if (!/[?&](code|error)=/.test(t)) return "This address is incomplete. Copy the full address from the address bar, including everything after the question mark.";
  return null;
}
