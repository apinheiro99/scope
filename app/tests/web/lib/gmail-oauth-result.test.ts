// Run: node --test tests/lib/gmail-oauth-result.test.ts
// What the renewal modal and Health say about the Gmail renewal (Story #43, ADR-0042).
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeOAuthResult, outcomeCode, needsFreshLink, quickCheckAddress, OAUTH_RESULT_OK, OAUTH_RESULT_STORED_UNVERIFIED } from "../../../web/src/lib/gmail-oauth-result.ts";
import { FAILURE_CLASSES } from "../../../src/gmail-failure.ts";

const FLOW_REASONS = ["consent_denied", "state_invalid", "state_expired", "missing_code", "invalid_callback", "no_refresh_token", "client_not_configured"];
// Failure classes the exchange / SecretStore can actually produce.
const EXCHANGE_CLASSES = ["auth_invalid_grant", "auth_invalid_client", "auth_other", "local_dependency", "network", "network_dns", "timeout"];
const ALL = [OAUTH_RESULT_OK, OAUTH_RESULT_STORED_UNVERIFIED, ...FLOW_REASONS, ...EXCHANGE_CLASSES, "something_unknown"];

test("nothing means no message", () => {
  assert.equal(describeOAuthResult(null), null);
  assert.equal(describeOAuthResult(""), null);
});

test("success and stored-but-unchecked are distinct and honest", () => {
  assert.equal(describeOAuthResult(OAUTH_RESULT_OK)?.tone, "success");
  assert.equal(describeOAuthResult(OAUTH_RESULT_STORED_UNVERIFIED)?.tone, "warning");
  assert.match(describeOAuthResult(OAUTH_RESULT_OK).body, /next scheduled/i, "success must not claim end-to-end recovery");
});

test("every flow reason and every exchange failure class has its own specific message", () => {
  const fallback = describeOAuthResult("definitely_unknown");
  for (const code of [...FLOW_REASONS, ...EXCHANGE_CLASSES]) {
    const v = describeOAuthResult(code);
    assert.equal(v.tone, "error", code);
    assert.notEqual(v.title, fallback.title, `${code} must not fall back to the generic message`);
  }
  for (const c of EXCHANGE_CLASSES) assert.ok(FAILURE_CLASSES.includes(c), `${c} is a real Gmail failure class`);
});

test("an unknown code gets a safe generic error, never a success", () => {
  assert.equal(describeOAuthResult("something_else").tone, "error");
});

test("user-facing wording has no protocol jargon", () => {
  for (const code of ALL) {
    const v = describeOAuthResult(code);
    assert.doesNotMatch(`${v.title} ${v.body}`.replace(/docs\/[\w./-]+/g, ""), /authorization code|pkce|verifier|redirect|mismatch|refresh token|oauth|invalid_grant|state\b/i, code);
  }
});

test("outcomeCode maps every backend outcome to one code", () => {
  assert.equal(outcomeCode({ ok: true, stored: true, verified: true }), OAUTH_RESULT_OK);
  assert.equal(outcomeCode({ ok: false, stored: true, verified: false, failureClass: "auth_invalid_grant" }), OAUTH_RESULT_STORED_UNVERIFIED);
  assert.equal(outcomeCode({ ok: false, stored: false, verified: false, reason: "consent_denied" }), "consent_denied");
  assert.equal(outcomeCode({ ok: false, stored: false, verified: false, failureClass: "auth_invalid_client" }), "auth_invalid_client");
  assert.equal(outcomeCode(null), "local_dependency", "an unreachable API is reported as SCOPE's own failure");
  assert.equal(outcomeCode({ ok: false, stored: false, verified: false }), "unknown");
});

test("only a mistaken paste keeps the same Google link; everything else needs a fresh one", () => {
  assert.equal(needsFreshLink("invalid_callback"), false);
  for (const code of ["consent_denied", "state_invalid", "state_expired", "missing_code", "auth_invalid_grant", "network"]) assert.equal(needsFreshLink(code), true, code);
});

test("quickCheckAddress: friendly hints before sending, silence for a plausible address", () => {
  assert.equal(quickCheckAddress(""), null);
  assert.equal(quickCheckAddress("   "), null);
  assert.equal(quickCheckAddress("http://localhost/?state=abc&code=4%2F0Ab&scope=x"), null);
  assert.equal(quickCheckAddress("localhost/?state=abc&code=4"), null, "browsers may hide the scheme");
  assert.equal(quickCheckAddress("http://localhost/?state=abc&error=access_denied"), null);
  assert.match(quickCheckAddress("hello"), /should start with http:\/\/localhost/);
  assert.match(quickCheckAddress("https://example.com/?code=1"), /should start with http:\/\/localhost/);
  assert.match(quickCheckAddress("http://localhost/"), /incomplete/);
});
