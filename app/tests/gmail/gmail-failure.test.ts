// tests/gmail/gmail-failure.test.ts — Gmail failure-class contract + classifier
// (Taiga SCOPE Story #41 / Task #46). Pure unit test: synthetic gaxios-shaped
// errors only — no network, no DB, no secret.
//
// Run: node tests/gmail/gmail-failure.test.ts

import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

const {
  FAILURE_CLASSES,
  GmailAuthError,
  classifyGmailError,
  failureClassToExitCode,
  exitCodeToFailureClass,
  describeCause,
  isFailureClass,
} = await import(pathToFileURL(join(ROOT, 'src', 'gmail-failure.ts')).href);

// Shaped like a real gaxios GaxiosError from OAuth2Client.getAccessToken().
function oauthError(code, description) {
  const e = new Error(code);
  e.response = { status: 400, data: { error: code, error_description: description } };
  return e;
}
function nodeError(code, message = code) {
  const e = new Error(message);
  e.code = code;
  return e;
}
function httpError(status) {
  const e = new Error(`Request failed with status code ${status}`);
  e.response = { status, data: '<html>upstream error</html>' };
  return e;
}

// 1. one fixture per class ------------------------------------------------
{
  const cases = [
    ['auth_invalid_grant', oauthError('invalid_grant', 'Token has been expired or revoked.')],
    ['auth_invalid_client', oauthError('invalid_client', 'The OAuth client was not found.')],
    ['auth_invalid_client', oauthError('unauthorized_client', 'Unauthorized')],
    ['auth_other', oauthError('invalid_scope', 'Bad scope')],
    ['network_dns', nodeError('ENOTFOUND', 'getaddrinfo ENOTFOUND oauth2.googleapis.com')],
    ['network', nodeError('ECONNREFUSED')],
    ['timeout', nodeError('ETIMEDOUT')],
    ['unknown', new Error('something nobody planned for')],
  ];
  const bad = cases.filter(([want, err]) => classifyGmailError(err) !== want);
  if (bad.length === 0) pass('classifier maps invalid_grant / invalid_client / other OAuth / DNS / network / timeout / unknown fixtures to distinct classes');
  else fail(`classifier mismatches: ${bad.map(([w, e]) => `${w} got ${classifyGmailError(e)}`).join('; ')}`);
}

// 2. system error codes split into DNS / timeout / network -----------------
{
  const want = { ENOTFOUND: 'network_dns', EAI_AGAIN: 'network_dns', ETIMEDOUT: 'timeout', ESOCKETTIMEDOUT: 'timeout', ECONNRESET: 'network', ECONNREFUSED: 'network', EHOSTUNREACH: 'network', ENETUNREACH: 'network', EPIPE: 'network' };
  const bad = Object.entries(want).filter(([c, cls]) => classifyGmailError(nodeError(c)) !== cls);
  if (bad.length === 0) pass('DNS codes -> network_dns, timeout codes -> timeout, socket codes -> network');
  else fail(`system codes misclassified: ${bad.map(([c]) => c).join(', ')}`);
}

// 3. HTTP status without an OAuth body --------------------------------------
{
  const g = (status, reason, apiStatus) => {
    const e = new Error('x');
    e.response = { status, data: { error: { code: status, message: 'm', status: apiStatus, errors: reason ? [{ reason }] : [] } } };
    return e;
  };
  const checks = [
    [httpError(503), 'provider_unavailable'], [httpError(500), 'provider_unavailable'], [httpError(502), 'provider_unavailable'],
    [httpError(429), 'provider_rate_limited'], [httpError(404), 'provider_error'], [httpError(400), 'provider_error'],
    [httpError(401), 'auth_other'], [httpError(408), 'timeout'],
    [g(403, 'insufficientPermissions', 'PERMISSION_DENIED'), 'auth_other'], [g(403, 'accessNotConfigured'), 'auth_other'],
    [g(403, 'rateLimitExceeded'), 'provider_rate_limited'], [g(403, 'userRateLimitExceeded'), 'provider_rate_limited'], [g(403, undefined, 'RESOURCE_EXHAUSTED'), 'provider_rate_limited'],
  ];
  const bad = checks.filter(([e, want]) => classifyGmailError(e) !== want);
  if (bad.length === 0) pass('HTTP 429/403-quota -> rate limited, 5xx -> unavailable, 401/403-permission -> auth_other, other 4xx -> provider_error, 408 -> timeout');
  else fail(`HTTP classification wrong: ${bad.map(([e, w]) => `${w} got ${classifyGmailError(e)}`).join('; ')}`);
}

// 3b. an aborted request (gaxios wraps AbortError) is a timeout ---------------
{
  const abort = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
  const wrapped = Object.assign(new Error('request aborted'), { cause: abort });
  if (classifyGmailError(abort) === 'timeout' && classifyGmailError(wrapped) === 'timeout' && /timed out/.test(describeCause(wrapped))) pass('AbortError (also nested in cause) classifies as timeout and the cause says so');
  else fail('abort not classified as timeout');
}

// 3c. describeCause keeps the HTTP status and Google reason --------------------
{
  const e = new Error('x');
  e.response = { status: 403, data: { error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } } };
  const d = describeCause(e);
  if (d === 'HTTP 403 (insufficientPermissions): Request had insufficient authentication scopes.') pass('describeCause carries HTTP status, Google reason and message');
  else fail(`describeCause lost context: ${d}`);
}

// 3d. a typed error keeps its own class whatever its cause looks like ---------
{
  const { GmailRunError } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-failure.ts')).href);
  if (classifyGmailError(new GmailRunError('local_dependency', 'm', { cause: nodeError('ENOTFOUND') })) === 'local_dependency') pass('GmailRunError class wins over the class of its cause');
  else fail('typed error overridden');
}

// 3e. the web app mirrors the class list (it cannot import src/) -------------
{
  const web = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'operational', 'dashboard-status.ts')).href);
  if (JSON.stringify([...web.FAILURE_CLASSES].sort()) === JSON.stringify([...FAILURE_CLASSES].sort())) pass('web FAILURE_CLASSES mirrors src/gmail-failure.ts');
  else fail('web FAILURE_CLASSES drifted from src/gmail-failure.ts');
}

// 3f. the published API contract names every class (it cannot drift from the code) -----
{
  const { readFileSync } = await import('fs');
  const contract = readFileSync(join(ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  const openapi = readFileSync(join(ROOT, 'src', 'observability-api', 'openapi.json'), 'utf8');
  const missing = FAILURE_CLASSES.filter((c) => !contract.includes(`\`${c}\``) || !openapi.includes(c));
  if (missing.length === 0) pass('ARCHITECTURE.md and openapi.json list every failure class');
  else fail(`API docs miss classes: ${missing.join(', ')}`);
}

// 4. OAuth error body wins over status and over a network-looking code ----
{
  const e = oauthError('invalid_grant', 'Bad Request');
  e.code = 'ECONNRESET';
  const s = oauthError('invalid_grant');
  s.response.status = 503;
  if (classifyGmailError(e) === 'auth_invalid_grant' && classifyGmailError(s) === 'auth_invalid_grant') {
    pass('response.data.error takes precedence over status and Node error code');
  } else fail('OAuth error body must win');
}

// 5. edge cases: non-Error throwables, missing response, nesting -----------
{
  const checks = [
    [classifyGmailError(undefined), 'unknown'],
    [classifyGmailError(null), 'unknown'],
    [classifyGmailError(42), 'unknown'],
    [classifyGmailError('boom'), 'unknown'],
    [classifyGmailError('invalid_grant'), 'auth_invalid_grant'],
    [classifyGmailError(new Error('invalid_grant')), 'auth_invalid_grant'],
    [classifyGmailError({ response: { data: { error: 'invalid_grant' } } }), 'auth_invalid_grant'],
    [classifyGmailError({ response: { data: {} } }), 'unknown'],
    [classifyGmailError(new Error('no response here')), 'unknown'],
    [classifyGmailError(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })), 'network_dns'],
  ];
  const bad = checks.filter(([got, want]) => got !== want);
  if (bad.length === 0) pass('edge cases (non-Error throwables, no response, bare invalid_grant, nested cause code) are total and deterministic');
  else fail(`edge-case mismatches: ${JSON.stringify(bad)}`);
}

// 6. never classify by the generic words expired/revoked -------------------
{
  const e = new Error('The token is expired or was revoked');
  if (classifyGmailError(e) === 'unknown' && classifyGmailError(new Error('Token revoked')) === 'unknown') {
    pass('free-text "expired"/"revoked" never yields an auth class');
  } else fail('classifier keyed off free text');
}

// 7. exit-code map: unique, non-zero, shell-safe, round-trips --------------
{
  const codes = FAILURE_CLASSES.map(failureClassToExitCode);
  const unique = new Set(codes).size === codes.length;
  const safe = codes.every((c) => Number.isInteger(c) && c >= 1 && c !== 2 && c < 126);
  const roundTrip = FAILURE_CLASSES.every((c) => exitCodeToFailureClass(failureClassToExitCode(c)) === c);
  if (unique && safe && roundTrip && failureClassToExitCode('unknown') === 1) {
    pass(`exit codes unique, non-zero, shell-safe, round-trip (${FAILURE_CLASSES.map((c) => `${c}=${failureClassToExitCode(c)}`).join(', ')})`);
  } else fail(`exit-code map invalid: ${JSON.stringify({ codes, unique, safe, roundTrip })}`);
}

// 8. unmapped codes fall back to unknown ------------------------------------
{
  if (
    [3, 99, 126, 127, 130, 137, 255, -1].every((c) => exitCodeToFailureClass(c) === 'unknown')
  ) pass('unmapped non-zero exit codes map to unknown');
  else fail('unmapped exit code not unknown');
}

// 9. GmailAuthError preserves class and cause --------------------------------
{
  const original = oauthError('invalid_grant', 'Token has been expired or revoked.');
  const err = new GmailAuthError('auth_invalid_grant', 'msg', { cause: original });
  if (
    err instanceof Error &&
    err.name === 'GmailAuthError' &&
    err.failureClass === 'auth_invalid_grant' &&
    err.cause === original
  ) pass('GmailAuthError carries failureClass and the original error as standard cause');
  else fail('GmailAuthError shape wrong');
}

// 10. describeCause and isFailureClass --------------------------------------
{
  const ok =
    describeCause(oauthError('invalid_grant', 'Token has been expired or revoked.')) === 'invalid_grant: Token has been expired or revoked.' &&
    describeCause(oauthError('invalid_grant')) === 'invalid_grant' &&
    describeCause(nodeError('ENOTFOUND', 'getaddrinfo ENOTFOUND x')) === 'getaddrinfo ENOTFOUND x' &&
    describeCause(nodeError('ECONNRESET', 'socket hang up')) === 'ECONNRESET: socket hang up' &&
    describeCause('plain') === 'plain' &&
    isFailureClass('network') &&
    !isFailureClass('nope') &&
    !isFailureClass(undefined);
  if (ok) pass('describeCause keeps Google error + description; isFailureClass guards the union');
  else fail('describeCause/isFailureClass mismatch');
}
