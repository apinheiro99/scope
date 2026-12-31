// The panel browser: one process owns the persistent profile and answers on loopback only. Uses the machine's Chrome.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { BrowserHost, launchOptions } from '../../src/browser/host.ts';
import { buildBrowserServer } from '../../src/browser/server.ts';
import { browserSettings } from '../../src/browser/settings.ts';

const profileDir = mkdtempSync(join(tmpdir(), 'panel-profile-'));
const PAGES: Record<string, string> = {
  '/': '<title>Home</title><a href="/other" target="_blank">Other</a>',
  '/other': '<title>Other</title>second tab',
  '/form': '<title>Form</title><body style="margin:0"><button style="position:absolute;left:0;top:0;width:200px;height:50px" onclick="document.title=\'clicked\'">Go</button><input id="name" style="position:absolute;left:0;top:100px;width:200px;height:30px">',
};
let site: Server, api: Server, host: BrowserHost, base: string, apiBase: string;

const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(apiBase + path, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
};
async function start() {
  host = new BrowserHost({ profileDir, headless: true, sandbox: process.getuid?.() !== 0 });
  api = buildBrowserServer(host);
  apiBase = await listen(api);
}
async function stop() {
  api.closeAllConnections();
  api.close();
  await host.close();
}

before(async () => {
  site = createServer((req, res) => {
    if (req.url === '/sign-in') return void res.writeHead(200, { 'set-cookie': 'session=kept; Max-Age=3600', 'content-type': 'text/html' }).end('<title>Signed in</title>');
    if (req.url === '/whoami') return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${req.headers.cookie ?? 'anonymous'}</title>`);
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[req.url ?? '/'] ?? '');
  });
  base = await listen(site);
  await start();
});
after(async () => {
  await stop();
  site.close();
  rmSync(profileDir, { recursive: true, force: true });
});

test('the profile folder is outside the application and the private files', () => {
  const settings = browserSettings({});
  assert.equal(settings.port, 4312);
  assert.equal(settings.headless, false);
  assert.throws(() => browserSettings({ SCOPE_BROWSER_PROFILE_DIR: join(import.meta.dirname, 'profile') }), /outside/);
  assert.throws(() => browserSettings({ SCOPE_PRIVATE_DIR: '/srv/private', SCOPE_BROWSER_PROFILE_DIR: '/srv/private/browser' }), /outside/);
});

test('ordinary Chrome, headed, sandboxed, driven by pipe', () => {
  const options = launchOptions({ headless: false });
  assert.equal(options.channel, 'chrome');
  assert.equal(options.headless, false);
  assert.equal(options.viewport, null);
  assert.equal(options.chromiumSandbox, true);
  assert.doesNotMatch((options.args ?? []).join(' '), /remote-debugging|no-sandbox/);
  assert.deepEqual(options.ignoreDefaultArgs, ['--enable-automation']);
  assert.ok(options.args?.includes('--disable-blink-features=AutomationControlled'));
});

test('sites are not told that the browser is automated', async () => {
  await call('/goto', { url: base });
  assert.equal(await (await host.page()).evaluate(() => navigator.webdriver), false);
});

test('opens a page and reports its tabs', async () => {
  assert.equal((await call('/goto', { url: base })).status, 200);
  const { json } = await call('/state');
  assert.equal(json.status, 'ok');
  assert.deepEqual(json.data.tabs.map((t: any) => [t.title, t.active]), [['Home', true]]);
});

test('follows a new tab', async () => {
  const page = await host.page();
  await Promise.all([page.context().waitForEvent('page'), page.click('text=Other')]);
  const active = await host.page();
  await active.waitForLoadState();
  assert.equal(active.url(), `${base}/other`);
  assert.equal((await call('/state')).json.data.tabs.length, 2);
  await active.close();
  assert.equal((await host.page()).url(), `${base}/`);
});

test('only web addresses are opened', async () => {
  for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'nonsense']) {
    assert.equal((await call('/goto', { url })).status, 400, url);
  }
});

test('refuses any caller that is a web page or uses a foreign host name', async () => {
  assert.equal((await call('/state', undefined, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('/goto', { url: base }, { 'sec-fetch-site': 'same-origin' })).status, 403);
  const status = await new Promise<number>((resolve) => request(`${apiBase}/state`, { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode!); }).end());
  assert.equal(status, 403);
});

test('the sign-in survives a restart of the browser', async () => {
  await call('/goto', { url: `${base}/sign-in` });
  await stop();
  await start();
  await call('/goto', { url: `${base}/whoami` });
  assert.equal((await call('/state')).json.data.tabs.find((t: any) => t.active).title, 'session=kept');
});

test('a closed browser is started again on the next request', async () => {
  await (await host.page()).context().close();
  assert.equal((await call('/goto', { url: base })).status, 200);
});

/** Reads the event stream until it has produced one event of each wanted name. */
async function events(...wanted: string[]): Promise<Record<string, any>> {
  const abort = new AbortController();
  const res = await fetch(`${apiBase}/events`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]) });
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const seen: Record<string, any> = {};
  let text = '';
  for await (const chunk of res.body!) {
    text += Buffer.from(chunk).toString();
    for (const [, name, data] of text.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)) seen[name] = JSON.parse(data);
    if (wanted.every((name) => seen[name])) break;
  }
  abort.abort();
  return seen;
}
const input = async (event: unknown) => assert.equal((await call('/input', event)).status, 200, JSON.stringify(event));

test('streams the screen of the tab in use with its size', async () => {
  await call('/goto', { url: `${base}/form` });
  const { frame, state } = await events('frame', 'state');
  assert.equal(Buffer.from(frame.image, 'base64').subarray(0, 2).toString('hex'), 'ffd8', 'a JPEG');
  assert.ok(frame.width > 500 && frame.height > 300);
  assert.equal(state.tabs.find((t: any) => t.active).title, 'Form');
  assert.equal((await events('frame')).frame.width, frame.width, 'a second viewer gets a picture too');
});

test('the owner clicks, types, pastes and navigates, and counts as using the browser', async () => {
  await input({ type: 'mouse', action: 'down', x: 20, y: 20, button: 'left' });
  await input({ type: 'mouse', action: 'up', x: 20, y: 20, button: 'left' });
  const page = await host.page();
  assert.equal(await page.title(), 'clicked');
  await input({ type: 'mouse', action: 'down', x: 20, y: 110, button: 'left' });
  await input({ type: 'mouse', action: 'up', x: 20, y: 110, button: 'left' });
  for (const key of ['J', 'o', 's', 'é']) await input({ type: 'text', text: key });
  await input({ type: 'paste', text: ' Silva' });
  await input({ type: 'key', key: 'Backspace' });
  assert.equal(await page.inputValue('#name'), 'José Silv');
  assert.equal(host.ownerIsUsing(), true);
  await input({ type: 'nav', action: 'goto', url: base });
  await input({ type: 'nav', action: 'back' });
  assert.equal((await host.page()).url(), `${base}/form`);
});

test('refuses input it does not understand', async () => {
  for (const event of [{}, { type: 'evaluate', script: '1' }, { type: 'mouse', action: 'down', x: 'a', y: 1 }, { type: 'nav', action: 'goto', url: 'file:///etc/passwd' }, { type: 'nav', action: 'tab', index: 99 }]) {
    assert.equal((await call('/input', event)).status, 400, JSON.stringify(event));
  }
});
