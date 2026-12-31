// tests/gmail/gmail-oauth-core.test.ts - client config, authorization URL and exchange (Story #43, ADR-0042).
// Run: node tests/run-suites.ts --only gmail-oauth-core
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

const core = await import(pathToFileURL(join(ROOT, 'src', 'gmail-oauth.ts')).href);
const setup = await import(pathToFileURL(join(ROOT, 'src', 'gmail-oauth-setup.ts')).href);

const DESKTOP = JSON.stringify({ installed: { client_id: 'cid.apps.googleusercontent.com', client_secret: 'not-a-CLIENT-SECRET', redirect_uris: ['http://localhost'] } });
const WEB = JSON.stringify({ web: { client_id: 'cid', client_secret: 's', redirect_uris: ['https://x.example.com/cb'] } });

function rejects(raw: string): string | null {
  try { core.parseClientConfig(raw); return null; } catch (e: any) { return e instanceof core.OAuthFlowError && e.reason === 'client_not_configured' ? e.message : `wrong error ${e}`; }
}

// parseClientConfig
{
  const c = core.parseClientConfig(DESKTOP);
  const rej = [rejects('not json'), rejects(WEB), rejects('{}'), rejects(JSON.stringify({ installed: { client_id: 'only-id' } }))];
  c.client_id === 'cid.apps.googleusercontent.com' && c.client_secret === 'not-a-CLIENT-SECRET' && rej.every((r) => r && !r.startsWith('wrong')) && !rej.join().includes('not-a-CLIENT-SECRET')
    ? pass('parseClientConfig accepts a Desktop client and rejects garbage, web clients and incomplete files without echoing secrets')
    : fail(`parseClientConfig: ${JSON.stringify({ c, rej })}`);
}

// buildAuthorization
{
  const { url, codeVerifier } = core.buildAuthorization({ client_id: 'cid', client_secret: 'not-a-CLIENT-SECRET' }, 'st');
  const u = new URL(url);
  u.searchParams.get('redirect_uri') === 'http://localhost' && u.searchParams.get('state') === 'st' && u.searchParams.get('code_challenge_method') === 'S256' && !url.includes(codeVerifier) && !url.includes('not-a-CLIENT-SECRET') && codeVerifier.length >= 43 && codeVerifier.length <= 128
    ? pass('buildAuthorization uses the loopback redirect, carries state and a PKCE challenge, and never puts the verifier or secret in the URL')
    : fail(`buildAuthorization: ${url}`);
}

// exchangeCode
{
  const puts: any[] = [];
  const store = { putSecret: async (s: string, k: string, v: string) => { puts.push({ s, k, v }); } };
  const r = await core.exchangeCode('c', store, { client: { client_id: 'cid', client_secret: 'not-a-CLIENT-SECRET' }, codeVerifier: 'v'.repeat(50), httpClient: { getToken: async () => ({ tokens: { access_token: 'a', refresh_token: 'r', expiry_date: 1893456000000 } }) } });
  const j = JSON.parse(puts[0]?.v ?? '{}');
  puts.length === 1 && puts[0].s === 'gmail' && puts[0].k === 'token' && j.refresh_token === 'r' && j.client_id === 'cid' && j.client_secret === 'not-a-CLIENT-SECRET' && j.expiry === '2030-01-01T00:00:00.000Z' && r.tokenJson === puts[0].v
    ? pass('exchangeCode stores the refreshable token (with client id/secret, ISO expiry) only at SecretStore gmail/token')
    : fail(`exchangeCode: ${JSON.stringify(puts)}`);
}

// setup command
{
  const put: any[] = [];
  const msg = await setup.importClient(DESKTOP, { putSecret: async (s: string, k: string, v: string) => { put.push({ s, k, v }); } });
  let webRejected = false;
  try { await setup.importClient(WEB, { putSecret: async () => undefined }); } catch { webRejected = true; }
  put.length === 1 && put[0].s === 'gmail' && put[0].k === 'oauth-client' && !msg.includes('not-a-CLIENT-SECRET') && webRejected
    ? pass('gmail:oauth-setup client stores the Desktop client JSON at gmail/oauth-client, prints no secret and refuses a web client')
    : fail(`importClient: ${JSON.stringify({ put, msg, webRejected })}`);

  const mk = (m: Record<string, string>) => ({ getSecret: async (s: string, k: string) => m[`${s}/${k}`] ?? null });
  const none = (await setup.describeStatus(mk({}))).join('\n');
  const full = (await setup.describeStatus(mk({ 'gmail/oauth-client': DESKTOP, 'gmail/token': JSON.stringify({ refresh_token: 'not-a-REFRESH-SECRET', client_secret: 'not-a-CLIENT-SECRET', expiry: '2030-01-01T00:00:00Z' }) }))).join('\n');
  /NOT configured/.test(none) && /no token stored/.test(none) && /configured \(Desktop app/.test(full) && /refresh token present/.test(full) && !/SECRET/.test(full)
    ? pass('gmail:oauth-setup status reports client and token presence and never prints a secret')
    : fail(`describeStatus: ${none} // ${full}`);
}
