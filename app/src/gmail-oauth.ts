/**
 * Gmail OAuth core for the ONE supported renewal flow (Taiga Story #43, ADR-0042).
 *
 * The user opens the Google authorization from the SCOPE renewal modal, approves
 * the access, and Google redirects to http://localhost - a page that is not
 * expected to load. The user pastes that address back into the modal; the server
 * (src/gmail-oauth-web.ts) validates it and calls `exchangeCode` here.
 *
 * Each installation has its own Google OAuth client of type "Desktop app" (the
 * installed-client loopback redirect). Its JSON, as Google issues it, lives in
 * SecretStore (scope=gmail, key=oauth-client); the renewed token goes to
 * SecretStore (scope=gmail, key=token) and nowhere else - no file, no backup.
 */
import { randomBytes, createHash } from "node:crypto";
import { OAuth2Client } from "google-auth-library";

/** The only OAuth scope list: reads mail and moves it between labels (src/gmail-filing.ts). It cannot delete permanently. */
export const SCOPES = ["https://www.googleapis.com/auth/gmail.modify"];
/** The only redirect: the installed-client loopback address. */
export const REDIRECT_URI = "http://localhost";
export const OAUTH_CLIENT_SECRET_SCOPE = "gmail";
export const OAUTH_CLIENT_ENTRY = "oauth-client";

export interface OAuthClientConfig {
  client_id: string;
  client_secret: string;
}

/** Outcomes of the renewal flow that are not an intake failure, so they have no entry in FAILURE_CLASSES (src/gmail-failure.ts). */
export type OAuthFlowReason =
  | "consent_denied"
  | "state_invalid"
  | "state_expired"
  | "missing_code"
  | "invalid_callback"
  | "no_refresh_token"
  | "client_not_configured";

export class OAuthFlowError extends Error {
  readonly reason: OAuthFlowReason;
  constructor(reason: OAuthFlowReason, message: string) {
    super(message);
    this.name = "OAuthFlowError";
    this.reason = reason;
  }
}

/** Where the renewed token is persisted - the SecretStore in production. */
export interface TokenSink {
  putSecret(scope: string, key: string, value: string): Promise<unknown>;
}

/**
 * Reads the Google OAuth client JSON exactly as Google issues it. Only the
 * "Desktop app" shape (`installed`) is accepted: it is the type whose loopback
 * redirect this flow relies on.
 */
export function parseClientConfig(raw: string): OAuthClientConfig {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OAuthFlowError("client_not_configured", "the OAuth client file is not valid JSON");
  }
  const section = parsed?.installed;
  if (!section) {
    throw new OAuthFlowError("client_not_configured", 'the OAuth client must be of type "Desktop app" (its JSON has an "installed" section)');
  }
  if (typeof section.client_id !== "string" || !section.client_id || typeof section.client_secret !== "string" || !section.client_secret) {
    throw new OAuthFlowError("client_not_configured", "the OAuth client JSON has no client_id/client_secret");
  }
  return { client_id: section.client_id, client_secret: section.client_secret };
}

function buildClient(client: OAuthClientConfig): OAuth2Client {
  return new OAuth2Client({ clientId: client.client_id, clientSecret: client.client_secret, redirectUri: REDIRECT_URI });
}

// PKCE code_verifier: 43-128 char unreserved-charset string (RFC 7636 section 4.1).
function generateCodeVerifier(): string {
  return randomBytes(64).toString("base64url");
}

function codeChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export interface AuthorizationRequest {
  url: string;
  codeVerifier: string;
}

/** Consent URL plus the PKCE verifier that must stay with the caller (never put in the URL). */
export function buildAuthorization(client: OAuthClientConfig, state: string): AuthorizationRequest {
  const codeVerifier = generateCodeVerifier();
  const url = buildClient(client).generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: SCOPES,
    state,
    code_challenge_method: "S256" as any,
    code_challenge: codeChallengeFor(codeVerifier),
  } as any);
  return { url, codeVerifier };
}

export interface ExchangeResult {
  tokenJson: string;
  expiryDate: number | null | undefined;
}

export async function exchangeCode(
  code: string,
  store: TokenSink,
  opts: {
    client: OAuthClientConfig;
    codeVerifier: string;
    /** Test seam for the Google token endpoint. */
    httpClient?: { getToken(options: any): Promise<{ tokens: any }> };
  },
): Promise<ExchangeResult> {
  const http = opts.httpClient ?? buildClient(opts.client);
  const { tokens } = await http.getToken({ code, codeVerifier: opts.codeVerifier, redirect_uri: REDIRECT_URI } as any);
  // Never replace a working credential with one that cannot refresh itself.
  if (!tokens.refresh_token) {
    throw new OAuthFlowError("no_refresh_token", "Google returned no refresh token, so nothing was stored");
  }
  const tokenJson = JSON.stringify({
    token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    token_uri: "https://oauth2.googleapis.com/token",
    client_id: opts.client.client_id,
    client_secret: opts.client.client_secret,
    scopes: tokens.scope?.split(" ") ?? SCOPES, // what Google granted, which may be less than what was asked
    expiry: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null,
  });
  // Canonical path (ADR-0034): gmail-intake.ts reads the token exclusively from SecretStore.
  await store.putSecret("gmail", "token", tokenJson);
  return { tokenJson, expiryDate: tokens.expiry_date };
}
