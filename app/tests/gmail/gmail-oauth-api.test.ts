// tests/gmail/gmail-oauth-api.test.ts — the OAuth routes of the observability API
// (Taiga Story #43). Isolated temp DB, injected flow: no Google, no live SecretStore.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from '../helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const sandbox = createSandbox('gmail-oauth-api-test-');
const prevScopeDb = process.env.SCOPE_DB;
const prevKeyPath = process.env.SCOPE_MASTER_KEY_PATH;
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');
process.env.SCOPE_MASTER_KEY_PATH = join(sandbox, 'keys', '.master-key'); // GET /schedulers reads the stored permission

const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
const { GmailOAuthWebFlow } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-oauth-web.ts')).href);
const { resetDbForTests, getDriver } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'db.ts')).href);
resetDbForTests();

const { OAuthFlowError } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-oauth.ts')).href);
const puts: string[] = [];
const flow = new GmailOAuthWebFlow({
  loadClient: async () => ({ client_id: 'cid.apps.googleusercontent.com', client_secret: 'not-a-CLIENT-SECRET' }),
  httpClient: { getToken: async () => ({ tokens: { access_token: 'not-a-ACCESS-SECRET', refresh_token: 'not-a-REFRESH-SECRET', expiry_date: 1893456000000 } }) },
  openStore: async () => ({ store: { putSecret: async (s: string, k: string) => { puts.push(`${s}/${k}`); } }, close: async () => undefined }),
  probe: async () => undefined,
});
const app = buildServer({ gmailOAuth: { flow } });
const H = { host: '127.0.0.1:4310' };

try {
  const start = await app.inject({ method: 'POST', url: '/integrations/gmail/oauth/start', headers: H, payload: {} });
  const sb = start.json();
  const url = new URL(sb.data.authorizationUrl);
  if (start.statusCode === 200 && sb.status === 'ok' && url.searchParams.get('redirect_uri') === 'http://localhost' && !JSON.stringify(sb).includes('not-a-CLIENT-SECRET')) {
    pass('POST /integrations/gmail/oauth/start returns the Google URL with the loopback redirect and no secret');
  } else fail(`start unexpected: ${start.statusCode} ${start.body}`);

  const state = url.searchParams.get('state');
  const address = `http://localhost/?state=${state}&code=THE-CODE&scope=x`;
  const done = await app.inject({ method: 'POST', url: '/integrations/gmail/oauth/complete', headers: H, payload: { address } });
  const db = done.json();
  if (done.statusCode === 200 && db.data.ok && db.data.verified && puts.join() === 'gmail/token' && !done.body.includes('SECRET') && !done.body.includes('THE-CODE')) {
    pass('POST /complete takes the pasted address, stores at gmail/token, reports verified, and the response carries no secret or code');
  } else fail(`complete unexpected: ${done.statusCode} ${done.body}`);

  const replay = await app.inject({ method: 'POST', url: '/integrations/gmail/oauth/complete', headers: H, payload: { address } });
  replay.json().data.reason === 'state_invalid' && puts.length === 1 ? pass('POST /complete rejects a replayed address without storing again') : fail(`replay unexpected: ${replay.body}`);

  const junk = await app.inject({ method: 'POST', url: '/integrations/gmail/oauth/complete', headers: H, payload: { address: 'hello' } });
  junk.statusCode === 200 && junk.json().data.reason === 'invalid_callback' ? pass('POST /complete answers a pasted text that is not the Google address with invalid_callback (no crash)') : fail(`junk unexpected: ${junk.statusCode} ${junk.body}`);

  const bad = await app.inject({ method: 'POST', url: '/integrations/gmail/oauth/complete', headers: H, payload: { address: 5 } });
  bad.statusCode === 400 ? pass('POST /complete rejects a non-string address with 400') : fail(`bad body not rejected: ${bad.statusCode}`);

  for (const path of ['start', 'complete']) {
    const cross = await app.inject({ method: 'POST', url: `/integrations/gmail/oauth/${path}`, headers: { ...H, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }, payload: {} });
    cross.statusCode >= 400 && puts.length === 1 ? pass(`a cross-site POST to /${path} is blocked by the origin guard`) : fail(`cross-site /${path} not blocked: ${cross.statusCode}`);
  }

  const noClient = buildServer({ gmailOAuth: { flow: new GmailOAuthWebFlow({ loadClient: async () => { throw new OAuthFlowError('client_not_configured', 'no client'); } }) } });
  const r = await noClient.inject({ method: 'POST', url: '/integrations/gmail/oauth/start', headers: H, payload: {} });
  r.statusCode === 409 && r.json().reason === 'client_not_configured' ? pass('start answers 409 client_not_configured when the installation has no Google client') : fail(`no-client unexpected: ${r.statusCode} ${r.body}`);
  await noClient.close();

  // Task #159: /schedulers exposes ONLY the metadata of when the Gmail credential was last written.
  {
    const before = (await app.inject({ method: 'GET', url: '/schedulers', headers: H })).json().data.schedulers;
    const gmailBefore = before.find((x: any) => x.name === 'gmail-intake');
    const othersClean = before.filter((x: any) => x.name !== 'gmail-intake').every((x: any) => x.credential === undefined);
    const db = getDriver();
    await db.exec("INSERT INTO dek_registry (version, wrapped_dek, iv, auth_tag, created_at, active) VALUES (1, ?, ?, ?, ?, TRUE)", [Buffer.from([0]), Buffer.from([0]), Buffer.from([0]), '2026-10-09T00:00:00.000Z']);
    await db.exec("INSERT INTO secrets (scope, key, ciphertext, iv, auth_tag, dek_version, created_at, updated_at) VALUES ('gmail', 'token', ?, ?, ?, 1, ?, ?)", [Buffer.from('DEADBEEF', 'hex'), Buffer.from([0]), Buffer.from([0]), '2026-10-09T01:00:00.000Z', '2026-10-09T03:00:00.000Z']);
    const after = (await app.inject({ method: 'GET', url: '/schedulers', headers: H })).json().data.schedulers.find((x: any) => x.name === 'gmail-intake');
    const one = (await app.inject({ method: 'GET', url: '/schedulers/gmail-intake', headers: H })).json().data;
    const payload = JSON.stringify(after);
    if (gmailBefore.credential?.updatedAt === null && after.credential.updatedAt === '2026-10-09T03:00:00.000Z' && one.credential.updatedAt === '2026-10-09T03:00:00.000Z' && othersClean && !/DEADBEEF|ciphertext/i.test(payload)) {
      pass('GET /schedulers (and /:name) expose gmail credential.updatedAt only: null before, the write time after, no value, other jobs unchanged');
    } else fail(`credential metadata wrong: before=${JSON.stringify(gmailBefore.credential)} after=${JSON.stringify(after.credential)} othersClean=${othersClean}`);
  }
} finally {
  await app.close();
  if (prevKeyPath === undefined) delete process.env.SCOPE_MASTER_KEY_PATH; else process.env.SCOPE_MASTER_KEY_PATH = prevKeyPath;
  if (prevScopeDb === undefined) delete process.env.SCOPE_DB;
  else process.env.SCOPE_DB = prevScopeDb;
  releaseSandbox(sandbox);
}
