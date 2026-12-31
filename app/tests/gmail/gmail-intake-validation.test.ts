// tests/gmail/gmail-intake-validation.test.ts — the pure validators that decide whether provider
// data is usable (Taiga SCOPE Story #131): token credentials, messages.list and messages.get
// payloads. No network, no DB, no secret. A legitimately empty mailbox must stay valid.
//
// Run: node tests/run-suites.ts --only gmail/gmail-intake-validation
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { parseTokenCredentials, validateListResponse, validateMessage } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-intake.ts')).href);
const { GmailRunError } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-failure.ts')).href);

const cls = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof GmailRunError ? e.failureClass : `untyped:${(e as Error).message}`; } };
const good = { refresh_token: 'r', client_id: 'c', client_secret: 's' };

// credentials
{
  const bad = [
    ['not json', '{x'], ['array', '[]'], ['string', '"x"'], ['null', 'null'], ['empty', '{}'],
    ['blank refresh_token', JSON.stringify({ ...good, refresh_token: '  ' })], ['number client_id', JSON.stringify({ ...good, client_id: 5 })],
    ['scopes not a list', JSON.stringify({ ...good, scopes: 'x' })], ['bad expiry', JSON.stringify({ ...good, expiry: 'soon' })], ['token not text', JSON.stringify({ ...good, token: 5 })],
  ].filter(([, j]) => cls(() => parseTokenCredentials(j)) !== 'auth_malformed_credentials');
  const ok = [good, { ...good, token: 't', scopes: ['a'], expiry: '2026-01-01T00:00:00.000Z' }, { ...good, expiry: null }].every((t) => cls(() => parseTokenCredentials(JSON.stringify(t))) === null);
  if (bad.length === 0 && ok) pass('parseTokenCredentials rejects every malformed shape as auth_malformed_credentials and accepts valid ones');
  else fail(`credential validation wrong: ${JSON.stringify(bad)} ok=${ok}`);
}

// the message must never echo a secret value or the parser's snippet of the input
{
  let text = '';
  try { parseTokenCredentials('{"refresh_token": "not-a-1//SECRET-VALUE-XYZ" oops'); } catch (e) { text = `${(e as Error).message} ${(e as any).detail}`; }
  if (text && !/SECRET-VALUE|oops/.test(text)) pass('malformed-credential errors never echo the input (no secret snippet)');
  else fail(`error text leaks input: ${text}`);
}

// messages.list
{
  const rejected = [undefined, null, '', '<html>', 5, [], {}, { messages: 'x', resultSizeEstimate: 1 }, { messages: [{}], resultSizeEstimate: 1 }, { messages: [{ id: '' }], resultSizeEstimate: 1 }, { messages: [{ id: 5 }], resultSizeEstimate: 1 }]
    .filter((d) => cls(() => validateListResponse(d)) !== 'provider_error');
  const empty = validateListResponse({ resultSizeEstimate: 0 });
  const some = validateListResponse({ messages: [{ id: 'a' }, { id: 'b' }], resultSizeEstimate: 2, nextPageToken: 'n' });
  if (rejected.length === 0 && empty.messages.length === 0 && some.messages.length === 2 && some.nextPageToken === 'n') pass('validateListResponse rejects non-objects / {} / malformed messages; accepts an empty mailbox and a real page');
  else fail(`list validation wrong: rejected-misses=${JSON.stringify(rejected)}`);
}

// messages.get
{
  const rejected = [undefined, null, '', {}, { id: 'm', payload: 'x' }, { id: 'other', payload: {} }, { payload: {} }]
    .filter((d) => cls(() => validateMessage(d, 'm')) !== 'provider_error');
  const ok = validateMessage({ id: 'm', payload: {} }, 'm');
  if (rejected.length === 0 && ok.id === 'm') pass('validateMessage requires the requested id and a payload object');
  else fail(`message validation wrong: ${JSON.stringify(rejected)}`);
}
