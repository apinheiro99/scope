/**
 * The server side of the ONE Gmail OAuth renewal flow (Taiga Story #43, ADR-0042).
 *
 *  1. `start()` creates a single-use authorization request and returns the Google URL.
 *  2. The user approves in Google; the browser is sent to http://localhost, which is
 *     not expected to load. The user copies that address and pastes it in the SCOPE modal.
 *  3. `completeFromAddress()` parses the pasted address HERE (never in the browser),
 *     validates it, exchanges the code, stores the token ONLY in SecretStore and
 *     proves it with the same `authenticate()` the intake uses.
 *
 * `state` is 256 random bits, single use, 10-minute TTL, kept in memory with the PKCE
 * verifier; it is consumed BEFORE the exchange, so a replayed address finds nothing.
 * Neither the verifier, the code nor any token is logged or returned. Exchange failures
 * reuse the intake's failure classes (gmail-failure.ts); only outcomes that are not an
 * intake failure get an OAuthFlowReason.
 */
import { randomBytes, createHash } from "node:crypto";
import {
  buildAuthorization,
  exchangeCode,
  parseClientConfig,
  OAuthFlowError,
  OAUTH_CLIENT_SECRET_SCOPE,
  OAUTH_CLIENT_ENTRY,
  type OAuthClientConfig,
  type OAuthFlowReason,
  type TokenSink,
} from "./gmail-oauth.ts";
import { classifyGmailError, describeCause, type FailureClass } from "./gmail-failure.ts";

export const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 10;
const MAX_ADDRESS_LENGTH = 4096;

interface Pending {
  codeVerifier: string;
  client: OAuthClientConfig;
  expiresAt: number;
}

export interface OpenedStore {
  store: TokenSink & { getSecret?(scope: string, key: string): Promise<string | null> };
  close(): Promise<void>;
}

export interface WebFlowDeps {
  now?: () => number;
  ttlMs?: number;
  /** Test seam for the Google token endpoint. */
  httpClient?: { getToken(options: any): Promise<{ tokens: any }> };
  /** Loads this installation's Google OAuth client (production: SecretStore). */
  loadClient?: () => Promise<OAuthClientConfig>;
  /** Opens the SecretStore (production: the live encrypted store). */
  openStore?: () => Promise<OpenedStore>;
  /** Proves the stored token works (production: the intake's own authenticate()). */
  probe?: () => Promise<void>;
}

export interface CompleteInput {
  state?: string | null;
  code?: string | null;
  /** The `error` parameter Google sends when consent is not granted. */
  error?: string | null;
}

export interface CompleteOutcome {
  ok: boolean;
  /** The new token is in SecretStore. */
  stored: boolean;
  /** authenticate() succeeded with the stored token. */
  verified: boolean;
  reason?: OAuthFlowReason;
  failureClass?: FailureClass;
  /** Operational cause text (Google's own words); never contains a token or code. */
  detail?: string;
}

async function defaultOpenStore(): Promise<OpenedStore> {
  const { bootstrapLiveSecrets } = await import("./secrets-live-bootstrap.ts");
  const { db, secretStore } = await bootstrapLiveSecrets();
  return { store: secretStore, close: () => db.close() };
}

async function defaultLoadClient(): Promise<OAuthClientConfig> {
  const opened = await defaultOpenStore();
  try {
    const raw = await opened.store.getSecret?.(OAUTH_CLIENT_SECRET_SCOPE, OAUTH_CLIENT_ENTRY);
    if (!raw) throw new OAuthFlowError("client_not_configured", "no Google OAuth client is configured for this installation");
    return parseClientConfig(raw);
  } finally {
    await opened.close().catch(() => undefined);
  }
}

async function defaultProbe(): Promise<void> {
  const { bootstrapLiveSecrets } = await import("./secrets-live-bootstrap.ts");
  const { authenticate } = await import("./gmail-intake.ts");
  const { db, secretStore } = await bootstrapLiveSecrets();
  try {
    await authenticate(secretStore);
  } finally {
    await db.close();
  }
}

/**
 * Reads the address Google redirected the browser to (http://localhost/?state=...&code=...).
 * Returns null when what was pasted is not that address. Lenient only about the scheme,
 * which some browsers hide in the address bar.
 */
export function parseCallbackAddress(raw: string): CompleteInput | null {
  const text = (raw ?? "").trim();
  if (!text || text.length > MAX_ADDRESS_LENGTH) return null;
  const withScheme = /^(localhost|127\.0\.0\.1|\[::1\])([:/?]|$)/i.test(text) ? `http://${text}` : text;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "http:" || !loopback) return null;
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  if (!code && !error) return null;
  return { state, code, error };
}

export class GmailOAuthWebFlow {
  private readonly pending = new Map<string, Pending>();
  private readonly deps: WebFlowDeps;

  constructor(deps: WebFlowDeps = {}) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Begins one authorization. Throws OAuthFlowError("client_not_configured") when this installation has no client yet. */
  async start(): Promise<{ authorizationUrl: string; expiresInSeconds: number }> {
    const client = await (this.deps.loadClient ?? defaultLoadClient)();
    const ttl = this.deps.ttlMs ?? PENDING_TTL_MS;
    this.evictExpired();
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const state = randomBytes(32).toString("base64url");
    const { url, codeVerifier } = buildAuthorization(client, state);
    this.pending.set(state, { codeVerifier, client, expiresAt: this.now() + ttl });
    return { authorizationUrl: url, expiresInSeconds: Math.floor(ttl / 1000) };
  }

  /** Completes the flow from the address the user pasted. */
  async completeFromAddress(address: string): Promise<CompleteOutcome> {
    const parsed = parseCallbackAddress(address);
    if (!parsed) {
      return { ok: false, stored: false, verified: false, reason: "invalid_callback", detail: "that is not the address Google redirected to" };
    }
    return this.complete(parsed);
  }

  async complete(input: CompleteInput): Promise<CompleteOutcome> {
    const fail = (extra: Partial<CompleteOutcome>): CompleteOutcome => ({ ok: false, stored: false, verified: false, ...extra });

    const state = input.state ?? "";
    const entry = state ? this.pending.get(state) : undefined;
    if (!entry) return fail({ reason: "state_invalid", detail: "unknown or already used authorization request" });
    this.pending.delete(state); // single use: consumed before anything else can fail
    if (entry.expiresAt <= this.now()) return fail({ reason: "state_expired", detail: "the authorization request expired" });

    if (input.error) {
      if (input.error === "access_denied") return fail({ reason: "consent_denied", detail: "consent was not granted" });
      const safe = /^[a-z_]{1,64}$/.test(input.error) ? input.error : "unspecified";
      return fail({ failureClass: "auth_other", detail: `Google reported an authorization error: ${safe}` });
    }
    if (!input.code) return fail({ reason: "missing_code", detail: "the address carried no authorization" });

    let opened: OpenedStore;
    try {
      opened = await (this.deps.openStore ?? defaultOpenStore)();
    } catch (e) {
      return fail({ failureClass: "local_dependency", detail: describeCause(e) });
    }

    try {
      let storeFailed = false;
      const sink: TokenSink = {
        putSecret: async (scope, key, value) => {
          try {
            return await opened.store.putSecret(scope, key, value);
          } catch (e) {
            storeFailed = true;
            throw e;
          }
        },
      };
      try {
        await exchangeCode(input.code, sink, { client: entry.client, codeVerifier: entry.codeVerifier, httpClient: this.deps.httpClient });
      } catch (e) {
        if (e instanceof OAuthFlowError) return fail({ reason: e.reason, detail: e.message });
        return fail({ failureClass: storeFailed ? "local_dependency" : classifyGmailError(e), detail: describeCause(e) });
      }
    } finally {
      await opened.close().catch(() => undefined);
    }

    try {
      await (this.deps.probe ?? defaultProbe)();
    } catch (e) {
      return { ok: false, stored: true, verified: false, failureClass: classifyGmailError(e), detail: describeCause(e) };
    }
    return { ok: true, stored: true, verified: true };
  }

  private evictExpired(): void {
    const t = this.now();
    for (const [state, p] of this.pending) if (p.expiresAt <= t) this.pending.delete(state);
  }

  /** For tests: S256 challenge of a verifier. */
  static challengeOf(verifier: string): string {
    return createHash("sha256").update(verifier).digest("base64url");
  }
}
