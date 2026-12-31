// tests/gmail/gmail-filing.test.ts — finished e-mail is moved into the "Scope" labels (src/gmail-filing.ts).
// The unit part drives the filing against an in-memory mailbox; the last part runs the real intake child
// through the fault harness. Never opens the operational DB or Google.
import { pass, fail } from '../helpers.mjs';
import { createSandbox, startFakeGoogle, fakeTokenJson, type Plan } from '../support/gmail-fault-harness.ts';

const check = (ok: boolean, what: string, got?: unknown) => (ok ? pass(what) : fail(`${what}${got === undefined ? '' : ` — got ${JSON.stringify(got)}`}`));

const sandbox = await createSandbox();
const google = await startFakeGoogle();
const { FILING_LABELS, fileProcessedMail, readFilingStatus } = await import('../../src/gmail-filing.ts');
const { ensureGmailFilingSchema } = await import('../../src/gmail-filing-migration.ts');
const { buildEmailQueueItem } = await import('../../src/email-intake-envelope.ts');
const { enqueueIntakeItem } = await import('../../src/intake-queue-store.ts');

interface Mail { from: string; subject?: string; body?: string; links?: string[] }
const ID = (n: number) => n.toString(16).padStart(16, '0');
const ALERT: Mail = { from: 'Alerts <noreply@alerts.example.com>', subject: 'New jobs', body: 'Jobs. unsubscribe' };
const envelope = (id: string, m: Mail) => ({
  messageId: id, subject: m.subject ?? 'Hello', from: m.from, senderDomain: m.from.match(/@([\w.-]+)/)![1], date: '', labelIds: ['INBOX'], bodyText: m.body ?? '', links: m.links ?? [],
});

const httpError = (status: number, reason: string) => Object.assign(new Error(reason), { response: { status, data: { error: { code: status, message: reason, errors: [{ reason }] } } } });

/** In-memory mailbox exposing only what filing may call: any other method is a TypeError. */
function fakeMailbox() {
  const labels = new Map<string, string>([['INBOX', 'INBOX'], ['CATEGORY_UPDATES', 'CATEGORY_UPDATES']]); // id -> name
  const mail = new Map<string, Set<string>>();
  const calls: string[] = [];
  const state = { fail: null as null | ((call: string) => Error | null) };
  const call = (name: string) => { calls.push(name); const e = state.fail?.(name); if (e) throw e; };
  const gmail = { users: {
    labels: {
      list: async () => { call('labels.list'); return { data: { labels: [...labels].map(([id, name]) => ({ id, name })) } }; },
      create: async ({ requestBody }: any) => { call('labels.create'); const id = `L${labels.size}`; labels.set(id, requestBody.name); return { data: { id } }; },
    },
    messages: { batchModify: async ({ requestBody: r }: any) => {
      call('batchModify');
      if (r.ids.some((id: string) => !mail.has(id))) throw httpError(404, 'notFound');
      for (const id of r.ids) { for (const l of r.removeLabelIds) mail.get(id)!.delete(l); for (const l of r.addLabelIds) mail.get(id)!.add(l); }
      return { data: '' };
    } },
  } };
  return { gmail, calls, state, mail, labels, on: (id: string) => [...(mail.get(id) ?? [])].map((l) => labels.get(l)!).sort() };
}

const db = sandbox.db;
try {
  console.log('\nGmail filing into the Scope labels');
  await db.exec('ALTER TABLE gmail_filed_messages RENAME TO gmail_filed_messages_baseline');
  await ensureGmailFilingSchema(db);
  await ensureGmailFilingSchema(db);
  pass('the migration creates the table on a database without it and is idempotent');

  const box = fakeMailbox();
  const reread = new Map<string, Mail>();
  const put = async (n: number, m: Mail, status: string, extraction: string | null) => {
    await enqueueIntakeItem(db, buildEmailQueueItem(envelope(ID(n), m), 'x'));
    await db.exec('UPDATE intake_items SET status = ?, extraction_status = ? WHERE origin_ref = ?', [status, extraction, ID(n)]);
    box.mail.set(ID(n), new Set(['INBOX', 'CATEGORY_UPDATES']));
  };
  let clock = Date.now();
  const reprocess = (n: number, extraction: string) =>
    db.exec('UPDATE intake_items SET extraction_status = ?, updated_at = ? WHERE origin_ref = ?', [extraction, new Date(clock += 1000).toISOString(), ID(n)]);
  const file = () => fileProcessedMail(async () => ({
    db, gmail: box.gmail, concurrency: 2,
    policy: { denylistKeywords: ['interview scheduled', 'your application'], alertDomains: new Set(['known-alerts.example.com', 'alerts.example.com', 'myjobhelper.com']) },
    readEnvelope: async (id: string) => { const m = reread.get(id); if (!m) throw httpError(404, 'notFound'); return envelope(id, m); },
  }));
  const same = (n: number, want: string[], what: string) => check(JSON.stringify(box.on(ID(n))) === JSON.stringify([...want].sort()), what, box.on(ID(n)));

  await put(1, ALERT, 'success', 'ok');
  await put(2, ALERT, 'partial', 'partial');
  await put(3, ALERT, 'success', 'unrecognized');
  await put(4, { from: 'Ana <ana@staffing.example.com>', body: 'Hi, a role for you. unsubscribe' }, 'success', 'unrecognized');
  await put(5, { ...ALERT, subject: 'Interview scheduled' }, 'success', 'unrecognized');
  await put(6, { ...ALERT, body: 'Please complete assessment. unsubscribe' }, 'success', 'unrecognized');
  await put(7, { ...ALERT, links: ['https://www.linkedin.com/messaging/thread/abc'] }, 'success', 'ok');
  await put(8, { from: 'Daily <daily@known-alerts.example.com>', body: 'News. unsubscribe' }, 'success', 'unrecognized');
  for (const [n, status] of [[10, 'pending'], [11, 'running'], [12, 'retry'], [13, 'failed']] as const) await put(n, ALERT, status, null);
  await put(14, ALERT, 'success', 'unrecognized');
  await put(15, ALERT, 'success', 'unrecognized');
  await put(16, ALERT, 'success', 'ok');
  await db.exec('UPDATE intake_items SET payload = NULL WHERE origin_ref IN (?, ?)', [ID(14), ID(15)]);
  reread.set(ID(14), ALERT);
  await put(17, { from: 'Google Agenda <calendar-notification@google.com>', body: 'Interview tomorrow. unsubscribe' }, 'success', 'ok');
  await put(18, { from: 'MJH <info@alerts.myjobhelper.com>', subject: 'Acme IS INTERESTED in seeing your application', body: 'Jobs. unsubscribe' }, 'success', 'ok');
  await put(19, { from: 'Social <noreply@social.example.net>', body: 'Ana wrote to you. unsubscribe' }, 'success', 'unrecognized');
  box.mail.delete(ID(15));
  box.mail.delete(ID(16));

  const first = await file();
  const { jobs, noJob } = FILING_LABELS;
  check(first.state === 'ok' && first.filed === 6, 'the backlog is filed', first);
  check(JSON.stringify([...box.labels.values()].slice(2)) === JSON.stringify(['Scope', jobs, noJob]), 'the three labels are created, parent first', [...box.labels.values()]);
  same(1, [jobs], 'a job (ok) goes to Vagas and leaves the inbox');
  same(2, [jobs], 'a job (partial) goes to Vagas');
  same(3, [noJob], 'automated mail without a job goes to Sem vaga and leaves the inbox');
  same(4, ['CATEGORY_UPDATES', 'INBOX'], 'a direct conversation or application answer (4) is left as it is');
  same(5, ['CATEGORY_UPDATES', 'INBOX'], 'a direct conversation or application answer (5) is left as it is');
  same(6, ['CATEGORY_UPDATES', 'INBOX'], 'a direct conversation or application answer (6) is left as it is');
  same(7, ['CATEGORY_UPDATES', 'INBOX'], 'a direct conversation or application answer (7) is left as it is');
  same(17, ['CATEGORY_UPDATES', 'INBOX'], 'Google Calendar mail is left exactly as it is');
  same(18, [jobs], 'a MyJobHelper "your application" digest is not correspondence');
  same(19, ['CATEGORY_UPDATES', 'INBOX'], 'bulk mail without a job from a sender that is no job source is left alone');
  same(8, [noJob], 'bulk mail from a known alert domain goes to Sem vaga');
  for (const n of [10, 11, 12, 13]) same(n, ['CATEGORY_UPDATES', 'INBOX'], `an unfinished or failed item (${n}) is untouched`);
  same(14, [noJob], 'an item whose payload retention cleared is classified by reading the message again');

  let before = box.calls.length;
  check((await file()).filed === 0 && box.calls.length === before, 'a second run makes no Gmail call (messages gone from the mailbox included)');

  box.mail.set(ID(1), new Set(['INBOX']));
  await reprocess(1, 'partial');
  before = box.calls.length;
  await file();
  same(1, ['INBOX'], 'mail moved back by hand is left alone when reprocessing gives the same label');
  check(!box.calls.slice(before).includes('labels.create') && !box.calls.slice(before).includes('batchModify'), 'existing labels are found, not created again');

  await reprocess(3, 'ok');
  await reprocess(4, 'ok');
  await file();
  same(3, [jobs], 'a reprocessed item moves to its new label and loses the old one');
  same(4, ['CATEGORY_UPDATES', 'INBOX'], 'reprocessing never moves a direct conversation');
  await db.exec("UPDATE intake_items SET payload = replace(payload, 'New jobs', 'Interview scheduled') WHERE origin_ref = ?", [ID(3)]);
  await reprocess(3, 'unrecognized');
  await file();
  same(3, [jobs], 'a message later seen as an application answer is not moved again');

  await put(20, ALERT, 'success', 'ok');
  box.state.fail = (c) => (c === 'batchModify' ? httpError(503, 'backendError') : null);
  const down = await file();
  check(down.state === 'failed' && down.failureClass === 'provider_unavailable', 'an API failure is a returned status, never an exception', down);
  box.state.fail = null;
  await file();
  same(20, [jobs], 'the next run files what the failed one could not');

  console.log('\nReal intake child: reading survives a missing permission');
  await sandbox.seedToken(fakeTokenJson({ scopes: ['https://www.googleapis.com/auth/gmail.readonly'] }));
  const NEW_ID = ID(0xabc);
  const message = { id: NEW_ID, labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Alerts <noreply@linkedin.com>' }, { name: 'Subject', value: 'News' }], body: { data: Buffer.from('Nothing here').toString('base64url') } } };
  const mailbox: Plan = (k) => (k === 'list' ? { body: { messages: [{ id: NEW_ID }], resultSizeEstimate: 1 } } : k === 'get' ? { body: message } : undefined);
  const denied: Plan = (k, r) => (k === 'label-create' ? { status: 403, body: { error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } } } : mailbox(k, r));
  google.setPlan(denied);
  const refused = await sandbox.run({ mode: 'redirect', port: google.port });
  check(refused.row.status === 'completed', 'the run completes when filing lacks the permission', refused.row.error_message);
  const [read] = await db.query('SELECT status FROM intake_items WHERE origin_ref = ?', [NEW_ID]);
  check(read?.status === 'success', 'the new message was still read and extracted', read);
  check((await readFilingStatus(db))?.state === 'consent_needed' && refused.api.filing.state === 'consent_needed' && refused.api.credential.permission === 'read', 'the API reports that a new consent is needed', { filing: refused.api.filing, credential: refused.api.credential });
  check(/Authorize again/.test(refused.health?.title ?? '') && refused.health.actions.some((a: any) => a.intent === 'renew-email-access'), 'Health says so and offers the renewal', refused.health);

  await sandbox.seedToken(fakeTokenJson());
  google.setPlan(mailbox);
  const granted = await sandbox.run({ mode: 'redirect', port: google.port });
  check(granted.row.status === 'completed' && granted.api.filing.state === 'ok' && granted.api.credential.permission === 'organize' && granted.health === undefined, 'after the consent the next run files and Health is clean', { filing: granted.api.filing, credential: granted.api.credential, health: granted.health?.title });
  const writes = new Set(google.requests.filter((r) => r.kind !== 'token' && r.method !== 'GET').map((r) => r.url.split('?')[0]));
  check([...writes].every((u) => /\/(labels|messages\/batchModify)$/.test(u)) && writes.size === 2, 'the only Gmail writes are labels.create and messages.batchModify', [...writes]);
} finally {
  await google.close();
  await sandbox.cleanup();
}
