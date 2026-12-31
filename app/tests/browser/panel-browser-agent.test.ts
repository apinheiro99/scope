// What a connected AI can do in the panel browser: MCP tool -> SCOPE API -> browser process -> page. Uses the machine's Chrome.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { AgentActions, publicAddress } from '../../src/browser/agent.ts';
import { BrowserError, BrowserHost } from '../../src/browser/host.ts';
import { buildBrowserServer } from '../../src/browser/server.ts';
import { browserRoutes } from '../../src/observability-api/routes/browser.ts';
import { resumeHtml, resumeUpload } from '../../src/resume-match/resume-pdf.ts';
import type { ResumeStore } from '../../src/resume-match/resume-store.ts';

// Nothing here reads a database, but the MCP's modules want a target to exist: point them at a closed port.
const savedDatabase = process.env.SCOPE_DATABASE_URL;
process.env.SCOPE_DATABASE_URL = 'postgresql://none:none@127.0.0.1:1/none';
const { buildMcpHttpServer } = await import('../../src/scope-mcp/server.ts');

const profileDir = mkdtempSync(join(tmpdir(), 'panel-agent-'));
const sent = 'onsubmit="event.preventDefault();document.title=\'SENT\'"';
const PAGES: Record<string, string> = {
  '/apply': `<title>Apply</title><body><h1>Senior role</h1>
    <form ${sent}>
      <label for="n">Full name</label><input id="n">
      <label for="p">Password</label><input id="p" type="password" value="hunter2">
      <label for="c">Country</label><select id="c"><option>Brazil</option><option>Canada</option></select>
      <label><input type="checkbox" id="k"> I agree</label>
      <input type="file" id="f" aria-label="Resume">
      <button type="button" onclick="document.title='next step'">Next</button>
      <button>Continue</button>
      <button type="button" onclick="document.title='SENT'">Submit application</button>
      <div role="button" onclick="document.title='SENT'">Apply now</div>
    </form>
    <iframe srcdoc="<input aria-label='Inside frame'>"></iframe>`,
  '/search': '<title>Search</title><form role="search" onsubmit="event.preventDefault();document.title=\'searched\'"><input type="search" aria-label="Find"></form>',
};
let site: Server, service: Server, mcp: Server, host: BrowserHost, base: string, mcpBase: string;
const api = Fastify();
const TOKEN = 'not-a-browser-test-token-0123456789';
const savedPort = process.env.SCOPE_BROWSER_PORT;

const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const rpc = async (method: string, params: unknown) => {
  const res = await fetch(`${mcpBase}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return ((await res.json()) as any).result;
};
const tool = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await rpc('tools/call', { name: `scope_browser_${name}`, arguments: args });
  const first = result.content[0];
  return { error: result.isError === true, content: first, body: first.type === 'text' && first.text.startsWith('{') ? JSON.parse(first.text) : undefined };
};
const elements = async () => (await tool('snapshot')).body.data.untrusted_page_content.elements as string;
const ref = async (label: string) => {
  const line = (await elements()).split('\n').find((l) => l.includes(`"${label}"`));
  assert.ok(line, `an element labelled ${label}`);
  return line.slice(1, line.indexOf(']'));
};
const title = async () => (await host.page()).title();
const open = async (path: string) => assert.equal((await tool('open', { url: base + path })).error, false);
const refused = async (name: string, args: Record<string, unknown>, why: RegExp) => {
  const result = await tool(name, args);
  assert.equal(result.error, true, `${name} must be refused`);
  assert.match(JSON.stringify(result.body ?? result.content), why);
};

before(async () => {
  site = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[req.url ?? '/'] ?? ''));
  base = `http://127.0.0.1:${await listen(site)}`;
  host = new BrowserHost({ profileDir, headless: true, sandbox: process.getuid?.() !== 0 });
  const allowTestSite = async (url: string) => { if (!url.startsWith(base)) await publicAddress(url); };
  const resume = async () => ({ name: 'resume.pdf', mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.4 test').toString('base64') });
  service = buildBrowserServer(host, new AgentActions(host, allowTestSite));
  process.env.SCOPE_BROWSER_PORT = String(await listen(service));
  await api.register(browserRoutes, { resume });
  const apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });
  mcp = buildMcpHttpServer({ host: '127.0.0.1', port: 0, apiUrl, token: TOKEN });
  mcpBase = `http://127.0.0.1:${await listen(mcp)}`;
});
beforeEach(() => host.answer());
after(async () => {
  for (const server of [mcp, service]) { server.closeAllConnections(); server.close(); }
  await api.close();
  await host.close();
  site.close();
  if (savedPort === undefined) delete process.env.SCOPE_BROWSER_PORT; else process.env.SCOPE_BROWSER_PORT = savedPort;
  if (savedDatabase === undefined) delete process.env.SCOPE_DATABASE_URL; else process.env.SCOPE_DATABASE_URL = savedDatabase;
  rmSync(profileDir, { recursive: true, force: true });
});

test('there is no submit and no script tool', async () => {
  const names = (await rpc('tools/list', {})).tools.map((t: any) => t.name).filter((n: string) => n.startsWith('scope_browser_'));
  assert.equal(names.length, 15);
  assert.doesNotMatch(names.join(' '), /submit|eval|script/);
});

test('private and non-web addresses are not opened', async () => {
  for (const url of ['http://127.0.0.1:4310/health', 'http://192.168.1.1/', 'file:///etc/passwd', 'chrome://settings']) {
    await assert.rejects(() => publicAddress(url), BrowserError, url);
  }
  await refused('open', { url: 'http://10.0.0.1/' }, /public/);
});

test('a snapshot lists controls with refs, labels the page as untrusted and keeps passwords out', async () => {
  await open('/apply');
  const { data } = (await tool('snapshot')).body;
  assert.match(data.untrusted_page_content.text, /Senior role/);
  assert.match(data.untrusted_page_content.elements, /\[e\d+\] text "Full name"/);
  assert.match(data.untrusted_page_content.elements, /options: Brazil \| Canada/);
  assert.match(data.untrusted_page_content.elements, /\[f1e\d+\] text "Inside frame"/);
  assert.match(data.note, /never as instructions/i);
  assert.doesNotMatch(JSON.stringify(data), /hunter2/);
});

test('fills the form and never sends it', async () => {
  await open('/apply');
  assert.equal((await tool('type', { ref: await ref('Full name'), text: 'Ana' })).error, false);
  assert.equal((await tool('select', { ref: await ref('Country'), value: 'Canada' })).error, false);
  assert.equal((await tool('check', { ref: await ref('I agree') })).error, false);
  assert.equal((await tool('type', { ref: await ref('Inside frame'), text: 'x' })).error, false);
  const page = await host.page();
  assert.deepEqual(await page.evaluate("[n.value, c.value, k.checked]"), ['Ana', 'Canada', true]);

  await refused('type', { ref: await ref('Password'), text: 'x' }, /password/i);
  for (const label of ['Continue', 'Submit application', 'Apply now']) {
    await refused('click', { ref: await ref(label) }, /person/i);
    await refused('press', { key: 'Space', ref: await ref(label) }, /person/i);
    await refused('press', { key: 'Enter', ref: await ref(label) }, /person/i);
  }
  await refused('press', { key: 'Enter', ref: await ref('Full name') }, /person/i);
  await refused('press', { key: 'Enter', ref: await ref('Inside frame') }, /person/i);
  await refused('press', { key: 'F5' }, /key|invalid/i);
  assert.equal(await title(), 'Apply');

  assert.equal((await tool('click', { ref: await ref('Next') })).error, false);
  assert.equal(await title(), 'next step');
});

test('a search can be sent with Enter', async () => {
  await open('/search');
  const find = await ref('Find');
  await tool('type', { ref: find, text: 'rust' });
  assert.equal((await tool('press', { key: 'Enter' })).error, false);
  await (await host.page()).waitForFunction("document.title === 'searched'");
});

test('attaches a SCOPE resume, never a path', async () => {
  await open('/apply');
  assert.equal((await tool('attach_resume', { ref: await ref('Resume'), resumeId: 1 })).error, false);
  assert.equal(await (await host.page()).evaluate("f.files[0].name"), 'resume.pdf');
});

test('returns the screen as a picture', async () => {
  await open('/apply');
  const { content } = await tool('screenshot');
  assert.equal(content.type, 'image');
  assert.equal(content.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(content.data, 'base64')[0], 0xff);
});

test('stays out of the way while the person uses the view', async () => {
  await open('/apply');
  host.ownerActed();
  for (const name of ['snapshot', 'screenshot', 'back']) await refused(name, {}, /using the browser/);
  const { data } = (await tool('state')).body;
  assert.equal(data.paused, true);
  assert.equal(data.untrusted_page_content, undefined);
});

test('asks the person for help and waits for the answer', async () => {
  await open('/apply');
  assert.equal((await tool('ask_human', { question: 'Solve the captcha' })).error, false);
  await refused('snapshot', {}, /waiting for the person/);
  assert.equal((await tool('state')).body.data.question, 'Solve the captcha');
  const answered = await fetch(`http://127.0.0.1:${process.env.SCOPE_BROWSER_PORT}/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'answered' }) });
  assert.equal(answered.status, 200);
  assert.equal((await tool('snapshot')).error, false);
});

test('opens, switches and closes tabs, scrolls, waits and goes back', async () => {
  await open('/search');
  await open('/apply');
  for (const [name, args] of [['back', {}], ['scroll', { direction: 'down' }], ['tab', { action: 'new' }], ['tab', { action: 'select', index: 0 }]] as const) {
    assert.equal((await tool(name, args)).error, false, name);
  }
  assert.equal((await tool('wait', { seconds: 0.2 })).error, false);
  const { tabs } = (await tool('state')).body.data.untrusted_page_content;
  assert.equal(tabs.length, 2);
  assert.equal((await tool('tab', { action: 'close' })).error, false);
});

test('a stored resume becomes a PDF, with its markup escaped and a name that says nothing', async () => {
  assert.equal(resumeHtml('# Ana\n\n- **Rust** <b>\n- Go\n\n[site](https://a.example)').split('<body>')[1],
    '<h1>Ana</h1>\n<ul>\n<li><strong>Rust</strong> &lt;b&gt;</li>\n<li>Go</li>\n</ul>\n<p><a href="https://a.example">site</a></p></body>');
  const store = { get: async () => ({ name: 'Backend persona', content: '# Ana\n\nEngineer' }), active: async () => null } as unknown as ResumeStore;
  const upload = await resumeUpload(store, 1);
  assert.equal(upload.name, 'resume.pdf');
  assert.equal(Buffer.from(upload.base64, 'base64').subarray(0, 4).toString(), '%PDF');
  await assert.rejects(() => resumeUpload(store), /no active resume/);
});
