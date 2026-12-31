// tests/gmail/gmail-oauth-web.test.ts - the ONE Gmail OAuth renewal flow, server side (Story #43, ADR-0042).
// No network, no real credentials, no live DB: the token endpoint, the client config, the store
// and the authenticate() probe are injected.
//
// Run: node tests/run-suites.ts --only gmail-oauth-web

import { pass, fail, ROOT } from '../helpers.mjs';
import { existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

const { GmailOAuthWebFlow, PENDING_TTL_MS, parseCallbackAddress } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-oauth-web.ts')).href);
const { OAuthFlowError } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-oauth.ts')).href);

const CLIENT = { client_id: 'cid.apps.googleusercontent.com', client_secret: 'not-a-CLIENT-SECRET' };
const GOOD = { access_token: 'not-a-ACCESS-SECRET', refresh_token: 'not-a-REFRESH-SECRET', expiry_date: Date.parse('2030-01-01T00:00:00Z') };
const CODE = 'AUTH-CODE-SECRET';

function make(over: Record<string, any> = {}) {
  const puts: { scope: string; key: string; value: string }[] = [];
  const calls: string[] = [];
  const store = { putSecret: async (scope: string, key: string, value: string) => { calls.push('put'); puts.push({ scope, key, value }); } };
  const deps = {
    loadClient: async () => CLIENT,
    openStore: async () => ({ store, close: async () => { calls.push('close'); } }),
    probe: async () => { calls.push('probe'); },
    httpClient: { getToken: async () => ({ tokens: GOOD }) },
    ...over,
  };
  return { flow: new GmailOAuthWebFlow(deps), puts, calls };
}
const stateOf = (url: string) => new URL(url).searchParams.get('state') ?? '';
const addr = (state: string, extra = `code=${CODE}`) => `http://localhost/?state=${encodeURIComponent(state)}&${extra}&scope=https://www.googleapis.com/auth/gmail.modify`;

async function scenario(name: string, fn: () => Promise<void>) {
  try { await fn(); } catch (e: any) { fail(`${name}: threw ${e?.message ?? e}`); }
}

// --- parseCallbackAddress ------------------------------------------------------------------
{
  const ok = parseCallbackAddress(`  ${addr('abc')}\n`);
  const noScheme = parseCallbackAddress('localhost/?state=s&code=c');
  const ip = parseCallbackAddress('http://127.0.0.1:5000/?state=s&code=c');
  const denied = parseCallbackAddress('http://localhost/?state=s&error=access_denied');
  const bad = ['', '   ', 'hello', 'https://localhost/?state=s&code=c', 'http://evil.example/?state=s&code=c', 'http://localhost/?state=s', 'http://localhost/', 'x'.repeat(5000), 'ftp://localhost/?code=c'].map((t) => parseCallbackAddress(t));
  if (ok?.state === 'abc' && ok.code === CODE && noScheme?.code === 'c' && ip?.code === 'c' && denied?.error === 'access_denied' && bad.every((b) => b === null)) {
    pass('parseCallbackAddress reads a Google localhost redirect (tolerating a hidden scheme) and rejects everything else');
  } else fail(`parseCallbackAddress wrong: ${JSON.stringify({ ok, noScheme, ip, denied, bad })}`);
}

// --- start ---------------------------------------------------------------------------------
await scenario('start', async () => {
  const { flow } = make();
  const { authorizationUrl, expiresInSeconds } = await flow.start();
  const u = new URL(authorizationUrl);
  const good = u.hostname === 'accounts.google.com' && u.searchParams.get('redirect_uri') === 'http://localhost' &&
    u.searchParams.get('code_challenge_method') === 'S256' && (u.searchParams.get('code_challenge') ?? '').length >= 43 &&
    stateOf(authorizationUrl).length >= 43 && u.searchParams.get('access_type') === 'offline' && u.searchParams.get('prompt') === 'consent' &&
    u.searchParams.get('scope') === 'https://www.googleapis.com/auth/gmail.modify' && !authorizationUrl.includes('not-a-CLIENT-SECRET') && expiresInSeconds === PENDING_TTL_MS / 1000;
  good ? pass('start builds the Google URL: loopback redirect, modify scope, state, PKCE S256, no client secret') : fail(`unexpected URL ${authorizationUrl}`);
  const other = stateOf((await flow.start()).authorizationUrl);
  other !== stateOf(authorizationUrl) ? pass('every start gets its own unguessable state') : fail('two starts shared a state');
});
await scenario('start without client', async () => {
  const { flow } = make({ loadClient: async () => { throw new OAuthFlowError('client_not_configured', 'no client'); } });
  try { await flow.start(); fail('start must fail when this installation has no OAuth client'); }
  catch (e: any) { e instanceof OAuthFlowError && e.reason === 'client_not_configured' ? pass('start reports client_not_configured when the installation has no Google client') : fail(`unexpected ${e}`); }
});

// --- success -------------------------------------------------------------------------------
await scenario('success', async () => {
  const secretsDir = join(ROOT, '.secrets', 'gmail');
  const snap = () => (existsSync(secretsDir) ? readdirSync(secretsDir).sort().map((n) => `${n}:${statSync(join(secretsDir, n)).mtimeMs}`).join('|') : 'none');
  const before = snap();
  const logs: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig) as (keyof typeof orig)[]) (console as any)[k] = (...a: any[]) => { logs.push(a.map(String).join(' ')); };
  let received: any = null;
  let out: any;
  let url = '';
  const { flow, puts, calls } = make({ httpClient: { getToken: async (o: any) => { received = o; return { tokens: GOOD }; } } });
  try {
    url = (await flow.start()).authorizationUrl;
    out = await flow.completeFromAddress(addr(stateOf(url)));
  } finally { Object.assign(console, orig); }
  const challenge = new URL(url).searchParams.get('code_challenge');
  const pkce = received && GmailOAuthWebFlow.challengeOf(received.codeVerifier) === challenge && received.redirect_uri === 'http://localhost' && received.code === CODE;
  const stored = puts.length === 1 && puts[0].scope === 'gmail' && puts[0].key === 'token' && JSON.parse(puts[0].value).refresh_token === 'not-a-REFRESH-SECRET';
  const leaks = [JSON.stringify(out), ...logs].filter((t) => /SECRET|AUTH-CODE/.test(t));
  if (!out.ok || !out.stored || !out.verified) fail(`success outcome wrong: ${JSON.stringify(out)}`);
  else if (!pkce) fail('exchange did not use the verifier matching the challenge, the loopback redirect and the pasted code');
  else if (!stored) fail('token was not stored at gmail/token');
  else if (calls.join(',') !== 'put,close,probe') fail(`unexpected order ${calls.join(',')}`);
  else if (snap() !== before) fail('the flow touched the legacy .secrets/gmail directory');
  else if (leaks.length) fail(`a secret or the code leaked into the outcome or logs: ${leaks.length}`);
  else pass('success: PKCE matches, token stored only in SecretStore then verified, legacy .secrets untouched, no secret/code in outcome or logs');
});

// --- rejections ----------------------------------------------------------------------------
await scenario('replay', async () => {
  const { flow, puts } = make();
  const state = stateOf((await flow.start()).authorizationUrl);
  await flow.completeFromAddress(addr(state));
  const again = await flow.completeFromAddress(addr(state));
  again.reason === 'state_invalid' && puts.length === 1 ? pass('a replayed address is rejected (state_invalid) and stores nothing more') : fail(`replay: ${JSON.stringify(again)}`);
});
await scenario('bad state', async () => {
  const { flow, puts } = make();
  await flow.start();
  const a = await flow.completeFromAddress(addr('not-a-real-state'));
  const b = await flow.completeFromAddress('http://localhost/?code=c');
  a.reason === 'state_invalid' && b.reason === 'state_invalid' && puts.length === 0 ? pass('an unknown or missing state is rejected before any exchange') : fail(`bad state: ${JSON.stringify([a, b])}`);
});
await scenario('invalid address', async () => {
  const { flow, puts } = make();
  await flow.start();
  const outs = await Promise.all(['', 'hello', 'https://localhost/?state=a&code=b', 'http://evil.example/?state=a&code=b'].map((t) => flow.completeFromAddress(t)));
  outs.every((o) => o.reason === 'invalid_callback' && !o.stored) && puts.length === 0 ? pass('a pasted text that is not the Google localhost address is invalid_callback and changes nothing') : fail(`invalid address: ${JSON.stringify(outs)}`);
});
await scenario('invalid address keeps the request alive', async () => {
  const { flow, puts } = make();
  const state = stateOf((await flow.start()).authorizationUrl);
  await flow.completeFromAddress('oops');
  const out = await flow.completeFromAddress(addr(state));
  out.ok && puts.length === 1 ? pass('a mistaken paste does not burn the authorization: the user can paste again') : fail(`retry failed: ${JSON.stringify(out)}`);
});
await scenario('expired', async () => {
  let t = 1_000_000;
  const { flow, puts } = make({ now: () => t });
  const state = stateOf((await flow.start()).authorizationUrl);
  t += PENDING_TTL_MS + 1;
  const out = await flow.completeFromAddress(addr(state));
  out.reason === 'state_expired' && puts.length === 0 ? pass('an expired authorization is rejected (state_expired) and stores nothing') : fail(`expiry: ${JSON.stringify(out)}`);
});
await scenario('denied', async () => {
  const { flow, puts } = make();
  const state = stateOf((await flow.start()).authorizationUrl);
  const out = await flow.completeFromAddress(`http://localhost/?state=${encodeURIComponent(state)}&error=access_denied`);
  const after = await flow.completeFromAddress(addr(state));
  out.reason === 'consent_denied' && after.reason === 'state_invalid' && puts.length === 0 ? pass('consent denied is reported as consent_denied and the request is consumed') : fail(`denied: ${JSON.stringify([out, after])}`);
});
await scenario('google error', async () => {
  const { flow } = make();
  const out = await flow.completeFromAddress(`http://localhost/?state=${encodeURIComponent(stateOf((await flow.start()).authorizationUrl))}&error=invalid_scope`);
  out.failureClass === 'auth_other' && /invalid_scope/.test(out.detail ?? '') ? pass('another Google authorization error maps to auth_other with the error name') : fail(`google error: ${JSON.stringify(out)}`);
});
await scenario('missing code', async () => {
  const { flow, puts } = make();
  const state = stateOf((await flow.start()).authorizationUrl);
  const out = await flow.complete({ state, code: '' });
  out.reason === 'missing_code' && puts.length === 0 ? pass('an address without a code is reported as missing_code') : fail(`missing code: ${JSON.stringify(out)}`);
});

// --- exchange / store / probe failures -----------------------------------------------------
for (const [label, err, expected] of [
  ['code already used / expired', { response: { status: 400, data: { error: 'invalid_grant', error_description: 'Bad Request' } } }, 'auth_invalid_grant'],
  ['OAuth client rejected', { response: { status: 401, data: { error: 'invalid_client', error_description: 'Unauthorized' } } }, 'auth_invalid_client'],
  ['redirect not accepted', { response: { status: 400, data: { error: 'redirect_uri_mismatch', error_description: 'Bad Request' } } }, 'auth_other'],
  ['Google unreachable', Object.assign(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'), { code: 'ENOTFOUND' }), 'network_dns'],
] as const) {
  await scenario(label, async () => {
    const { flow, puts, calls } = make({ httpClient: { getToken: async () => { throw err; } } });
    const out = await flow.completeFromAddress(addr(stateOf((await flow.start()).authorizationUrl)));
    out.failureClass === expected && !out.stored && puts.length === 0 && !calls.includes('probe') ? pass(`exchange failure "${label}" -> ${expected}, nothing stored, no probe`) : fail(`"${label}": ${JSON.stringify(out)}`);
  });
}
await scenario('no refresh token', async () => {
  const { flow, puts } = make({ httpClient: { getToken: async () => ({ tokens: { access_token: 'a', expiry_date: 1 } }) } });
  const out = await flow.completeFromAddress(addr(stateOf((await flow.start()).authorizationUrl)));
  out.reason === 'no_refresh_token' && puts.length === 0 ? pass('a response without refresh token is rejected and the stored credential is untouched') : fail(`no refresh: ${JSON.stringify(out)}`);
});
await scenario('store write fails', async () => {
  const store = { putSecret: async () => { throw new Error('deadlock detected'); } };
  const { flow } = make({ openStore: async () => ({ store, close: async () => undefined }) });
  const out = await flow.completeFromAddress(addr(stateOf((await flow.start()).authorizationUrl)));
  out.failureClass === 'local_dependency' && !out.stored ? pass('a SecretStore write failure is local_dependency, stored=false') : fail(`store write: ${JSON.stringify(out)}`);
});
await scenario('store cannot open', async () => {
  const { flow } = make({ openStore: async () => { throw new Error('master key missing'); }, httpClient: { getToken: async () => { throw new Error('must not be called'); } } });
  const out = await flow.completeFromAddress(addr(stateOf((await flow.start()).authorizationUrl)));
  out.failureClass === 'local_dependency' ? pass('a SecretStore that cannot open fails before the single-use code is exchanged') : fail(`store open: ${JSON.stringify(out)}`);
});
await scenario('probe fails', async () => {
  const { flow } = make({ probe: async () => { throw { response: { status: 400, data: { error: 'invalid_grant' } } }; } });
  const out = await flow.completeFromAddress(addr(stateOf((await flow.start()).authorizationUrl)));
  !out.ok && out.stored && !out.verified && out.failureClass === 'auth_invalid_grant' ? pass('token stored but not verifiable is stored=true, verified=false with its class') : fail(`probe: ${JSON.stringify(out)}`);
});
await scenario('bounded', async () => {
  const { flow } = make();
  const first = stateOf((await flow.start()).authorizationUrl);
  for (let i = 0; i < 12; i++) await flow.start();
  const out = await flow.completeFromAddress(addr(first));
  out.reason === 'state_invalid' ? pass('pending authorizations are bounded (the oldest is evicted)') : fail(`bounded: ${JSON.stringify(out)}`);
});
