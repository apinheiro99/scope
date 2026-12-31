// src/gmail-failure.ts — single typed source of truth for *why* a Gmail Intake
// run failed (Taiga SCOPE Story #41 / Task #46, extended by Story #131).
//
// The class is operational evidence (ADR-0033: a log line is never a fact
// source). It travels child -> scheduler as a distinct process exit code and is
// persisted in scheduler_occurrences.failure_class; the original error is kept
// as the standard Error `cause` and never flattened into free text.

export const FAILURE_CLASSES = [
  // Authentication / authorization: the stored credential or OAuth client is not usable.
  "auth_invalid_grant", // Google rejected the refresh token (expired / revoked) -> renew
  "auth_missing_credentials", // no token stored -> set up
  "auth_malformed_credentials", // a token is stored but unreadable / incomplete -> re-create
  "auth_invalid_client", // Google rejected the OAuth client itself -> fix the client, renewal alone will not help
  "auth_other", // any other OAuth / 401 / 403-permission rejection
  // Reaching Google.
  "network", // connection refused / reset / unreachable
  "network_dns", // the name could not be resolved
  "timeout", // no answer within the bound
  // Google answered, but not usefully.
  "provider_rate_limited", // 429 / quota
  "provider_unavailable", // 5xx
  "provider_error", // other 4xx, or a payload that is not what the API contract promises
  // Our side.
  "local_dependency", // SecretStore / master key / PostgreSQL / filesystem / config
  "internal_error", // an unexpected exception inside the intake itself
  "unknown", // not classified (unmapped exit code, killed by signal, ...)
] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

export function isFailureClass(value: unknown): value is FailureClass {
  return typeof value === "string" && (FAILURE_CLASSES as readonly string[]).includes(value);
}

/** A failure of the Gmail Intake run that already knows its class. `detail` is the operational cause text. */
export class GmailRunError extends Error {
  readonly failureClass: FailureClass;
  readonly detail: string;

  constructor(failureClass: FailureClass, message: string, options?: { cause?: unknown; detail?: string }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "GmailRunError";
    this.failureClass = failureClass;
    this.detail = options?.detail ?? (options?.cause !== undefined ? describeCause(options.cause) : message);
  }
}

export class GmailAuthError extends GmailRunError {
  constructor(failureClass: FailureClass, message: string, options?: { cause?: unknown; detail?: string }) {
    super(failureClass, message, options);
    this.name = "GmailAuthError";
  }
}

// Exit 1 stays `unknown` (the pre-existing generic failure code). 2 and >=126
// have shell meaning, so the specific classes use 10-22.
const CLASS_TO_EXIT_CODE: Record<FailureClass, number> = {
  unknown: 1,
  auth_invalid_grant: 10,
  auth_missing_credentials: 11,
  auth_other: 12,
  network: 13,
  auth_malformed_credentials: 14,
  auth_invalid_client: 15,
  network_dns: 16,
  timeout: 17,
  provider_rate_limited: 18,
  provider_unavailable: 19,
  provider_error: 20,
  local_dependency: 21,
  internal_error: 22,
};

const EXIT_CODE_TO_CLASS = new Map<number, FailureClass>(
  (Object.entries(CLASS_TO_EXIT_CODE) as [FailureClass, number][]).map(([cls, code]) => [code, cls]),
);

export function failureClassToExitCode(failureClass: FailureClass): number {
  return CLASS_TO_EXIT_CODE[failureClass];
}

/** Unmapped non-zero codes (crashes, signals, future codes) are `unknown`. */
export function exitCodeToFailureClass(exitCode: number): FailureClass {
  return EXIT_CODE_TO_CLASS.get(exitCode) ?? "unknown";
}

const DNS_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME"]);
const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EADDRNOTAVAIL", "EPIPE", "UND_ERR_SOCKET",
]);
// Gmail reports quota / rate problems as 403 with one of these reasons (or 429).
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded", "limitExceeded"]);

function asRecord(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, any>) : null;
}

/** OAuth2 error code from a gaxios-shaped error (`response.data.error` as a string), if any. */
export function extractOAuthErrorCode(err: unknown): string | null {
  const data = asRecord(asRecord(asRecord(err)?.response)?.data);
  const code = data?.error;
  return typeof code === "string" && code.length > 0 ? code : null;
}

interface GoogleApiError {
  status: number | null;
  apiStatus: string | null;
  reason: string | null;
  message: string | null;
}

/** HTTP status plus the Google API error object (`response.data.error` as an object) of a gaxios-shaped error. */
function googleApiError(err: unknown): GoogleApiError {
  const rec = asRecord(err);
  const status = rec?.response?.status ?? rec?.status;
  const apiError = asRecord(asRecord(asRecord(rec?.response)?.data)?.error);
  const first = Array.isArray(apiError?.errors) ? asRecord(apiError!.errors[0]) : null;
  return {
    status: typeof status === "number" ? status : null,
    apiStatus: typeof apiError?.status === "string" ? apiError.status : null,
    reason: typeof first?.reason === "string" ? first.reason : null,
    message: typeof apiError?.message === "string" ? apiError.message : null,
  };
}

/** Error codes found on the error and down its `cause` chain (undici / node-fetch wrap the socket error). */
function codeChain(err: unknown): string[] {
  const codes: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== null && typeof cur === "object"; depth++) {
    const rec = cur as Record<string, any>;
    if (typeof rec.code === "string") codes.push(rec.code);
    cur = rec.cause;
  }
  return codes;
}

/** Error names found on the error and down its `cause` chain (an aborted request is an AbortError wrapped by gaxios). */
function nameChain(err: unknown): string[] {
  const names: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== null && typeof cur === "object"; depth++) {
    const rec = cur as Record<string, any>;
    if (typeof rec.name === "string") names.push(rec.name);
    cur = rec.cause;
  }
  return names;
}

/** Human-readable cause preserving Google's own words, with the HTTP status when there is one. */
export function describeCause(err: unknown): string {
  const rec = asRecord(err);
  const data = asRecord(asRecord(rec?.response)?.data);
  const oauth = typeof data?.error === "string" ? data.error : null;
  if (oauth) {
    const description = typeof data?.error_description === "string" ? data.error_description : null;
    return description ? `${oauth}: ${description}` : oauth;
  }
  const api = googleApiError(err);
  if (api.status !== null) {
    const tag = api.reason ?? api.apiStatus;
    const text = api.message ?? (err instanceof Error ? err.message : "no message");
    return `HTTP ${api.status}${tag ? ` (${tag})` : ""}: ${text}`;
  }
  if (err instanceof Error) {
    if (asRecord(rec?.response) === null && nameChain(err).some((n) => n === "TimeoutError" || n === "AbortError")) return `request timed out (${err.message})`;
    const code = typeof rec?.code === "string" ? rec.code : null;
    return code && !err.message.includes(code) ? `${code}: ${err.message}` : err.message;
  }
  return typeof err === "string" ? err : String(err);
}

/**
 * Pure, total classifier for any failure of a Gmail call (token refresh or API
 * request). Never keys off the generic words "expired"/"revoked" in free text;
 * decides from structured evidence only: a typed error, the OAuth error code,
 * the HTTP status and Google API reason, or the system error code.
 */
export function classifyGmailError(err: unknown): FailureClass {
  if (err instanceof GmailRunError) return err.failureClass;

  const oauth = extractOAuthErrorCode(err);
  if (oauth !== null) {
    if (oauth === "invalid_grant") return "auth_invalid_grant";
    if (oauth === "invalid_client" || oauth === "unauthorized_client") return "auth_invalid_client";
    return "auth_other";
  }

  const rec = asRecord(err);
  if (typeof err === "string" && err.trim() === "invalid_grant") return "auth_invalid_grant";
  if (err instanceof Error && err.message.trim() === "invalid_grant") return "auth_invalid_grant";

  const api = googleApiError(err);
  if (api.status !== null) {
    const { status } = api;
    if (status === 429) return "provider_rate_limited";
    if (status === 403) return (api.reason !== null && RATE_LIMIT_REASONS.has(api.reason)) || api.apiStatus === "RESOURCE_EXHAUSTED" ? "provider_rate_limited" : "auth_other";
    if (status === 401) return "auth_other";
    if (status === 408) return "timeout";
    if (status >= 500 && status < 600) return "provider_unavailable";
    if (status >= 400) return "provider_error";
  }

  // No HTTP response: the request never completed.
  if (asRecord(rec?.response) === null) {
    const codes = codeChain(err);
    if (codes.some((c) => DNS_ERROR_CODES.has(c))) return "network_dns";
    if (codes.some((c) => TIMEOUT_ERROR_CODES.has(c)) || nameChain(err).some((n) => n === "TimeoutError" || n === "AbortError") || rec?.type === "request-timeout") return "timeout";
    if (codes.some((c) => NETWORK_ERROR_CODES.has(c))) return "network";
  }
  return "unknown";
}

/**
 * Runs a Gmail call and turns any failure into a classified GmailRunError whose
 * detail names the call and keeps Google's own cause (HTTP status, OAuth code).
 * An error the classifier cannot place is the provider's fault until proven
 * otherwise (`provider_error`): the request reached Google and came back wrong.
 */
export async function providerCall<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: unknown) {
    if (e instanceof GmailRunError) throw e;
    const classified = classifyGmailError(e);
    const failureClass: FailureClass = classified === "unknown" ? "provider_error" : classified;
    throw new GmailRunError(failureClass, `[gmail-intake] ${what} failed: ${describeCause(e)}`, { cause: e, detail: `${what}: ${describeCause(e)}` });
  }
}

/** Google answered 404: the thing asked for does not exist (any more). */
export function isNotFound(err: unknown): boolean {
  return googleApiError(err instanceof GmailRunError ? err.cause : err).status === 404;
}
