// tests/gmail/gmail-auth-failure.test.ts — authenticate() typed errors and the
// exit code main() returns per failure class (Taiga SCOPE Story #41 / Task #47).
//
// Sandbox only: a temporary PostgreSQL DB, a temporary master key and a temporary
// log dir are wired through env BEFORE the modules load; the OAuth client is a
// stub, so there is no network, no real token and no write to app/PostgreSQL test database.
//
// Run: node tests/gmail/gmail-auth-failure.test.ts

import { pass, fail, ROOT, rmSync } from '../helpers.mjs';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

const savedEnv = Object.fromEntries(["SCOPE_DB", "SCOPE_MASTER_KEY_PATH", "SCOPE_LOG_DIR", "EMAIL_INTAKE_RUN_ID"].map((k) => [k, process.env[k]]));
const dir = mkdtempSync(join(tmpdir(), 'gmail-auth-failure-'));
const dbPath = join(dir, 'scope-test');
const keyPath = join(dir, '.master-key');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_MASTER_KEY_PATH = keyPath;
process.env.SCOPE_LOG_DIR = join(dir, 'logs');
delete process.env.EMAIL_INTAKE_RUN_ID;

const href = (...p) => pathToFileURL(join(ROOT, ...p)).href;
const { authenticate, main } = await import(href('src', 'gmail-intake.ts'));
const { GmailAuthError, failureClassToExitCode } = await import(href('src', 'gmail-failure.ts'));
const { bootstrapLiveSecrets } = await import(href('src', 'secrets-live-bootstrap.ts'));

const TOKEN = JSON.stringify({
  client_id: 'test-client',
  client_secret: 'not-a-test-secret',
  token: 'not-a-stub-access',
  refresh_token: 'not-a-stub-refresh',
});

function stub(getAccessToken) {
  return { createClient: () => ({ setCredentials() {}, getAccessToken }) };
}
function oauthError(code, description) {
  const e = new Error(code);
  e.response = { status: 400, data: { error: code, error_description: description } };
  return e;
}
function netError() {
  const e = new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com');
  e.code = 'ENOTFOUND';
  return e;
}

async function withStore(fn, { withToken = true } = {}) {
  const { db, secretStore } = await bootstrapLiveSecrets({ dbPath, masterKeyPath: keyPath });
  try {
    if (withToken) await secretStore.putSecret('gmail', 'token', TOKEN);
    else await secretStore.deleteSecret('gmail', 'token');
    await db.exec("UPDATE runtime_modules SET desired = 'on' WHERE module_key = 'gmail-intake'");
    return await fn(secretStore);
  } finally {
    await db.close();
  }
}

async function authFailure(deps, opts) {
  return withStore(async (store) => {
    try {
      await authenticate(store, deps);
      return null;
    } catch (e) {
      return e;
    }
  }, opts);
}

try {
  const invalidGrant = oauthError('invalid_grant', 'Token has been expired or revoked.');
  const network = netError();

  const eGrant = await authFailure(stub(async () => { throw invalidGrant; }));
  const eNet = await authFailure(stub(async () => { throw network; }));
  const eMissing = await authFailure(stub(async () => ({ token: 'x' })), { withToken: false });
  const eUnknown = await authFailure(stub(async () => { throw new Error('weird'); }));
  const eOther = await authFailure(stub(async () => { throw oauthError('invalid_client', 'client missing'); }));

  // 1. classes ----------------------------------------------------------------
  {
    const got = [eGrant, eNet, eMissing, eUnknown, eOther].map((e) => e instanceof GmailAuthError && e.failureClass);
    // network stub is an ENOTFOUND (DNS); an unclassifiable refresh error reached the endpoint and came back unusable -> provider_error; invalid_client has its own class (Story #131)
    const want = ['auth_invalid_grant', 'network_dns', 'auth_missing_credentials', 'provider_error', 'auth_invalid_client'];
    if (JSON.stringify(got) === JSON.stringify(want)) pass('authenticate() throws GmailAuthError with the right class for invalid_grant / network / missing token / unknown / other OAuth');
    else fail(`classes: ${JSON.stringify(got)}`);
  }

  // 2. success ----------------------------------------------------------------
  {
    const ok = await withStore(async (store) => {
      const gmail = await authenticate(store, stub(async () => ({ token: 'fresh' })));
      return gmail !== null && typeof gmail === 'object';
    });
    if (ok) pass('a successful refresh does not throw and returns a Gmail client');
    else fail('success path broken');
  }

  // 3. cause preserved ----------------------------------------------------------
  if (eGrant.cause === invalidGrant && eNet.cause === network) pass('cause is the original error object (invalid_grant and network)');
  else fail('cause not preserved');

  // 4. messages differ and are honest -----------------------------------------
  {
    const msgs = [eGrant, eNet, eMissing, eUnknown, eOther].map((e) => e.message);
    const distinct = new Set(msgs).size === msgs.length;
    const netHonest = !/expired|revoked/i.test(eNet.message) || /not an expired token/.test(eNet.message);
    const netNoRenew = !/Renew email access/.test(eNet.message) && /could not be reached/.test(eNet.message);
    const grantMsg = /invalid_grant: Token has been expired or revoked\./.test(eGrant.message) && /Renew email access/.test(eGrant.message);
    const unkNoRenew = !/Renew email access/.test(eUnknown.message);
    if (distinct && netHonest && netNoRenew && grantMsg && unkNoRenew) pass('messages are distinct; network says connectivity (no renewal hint, no "expired token" claim); invalid_grant carries Google error text + renewal hint');
    else fail(`messages: ${JSON.stringify({ distinct, netHonest, netNoRenew, grantMsg, unkNoRenew, msgs })}`);
  }

  // 5. main() returns the class-specific exit code -------------------------------
  async function mainExit(deps, opts) {
    // seed the sandbox DB/token exactly like withStore, then run main() against it
    await withStore(async () => {}, opts);
    const origLog = console.log, origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      return await main(['--apply'], { authenticateDeps: deps });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  }
  {
    const results = {
      grant: await mainExit(stub(async () => { throw invalidGrant; })),
      net: await mainExit(stub(async () => { throw network; })),
      missing: await mainExit(stub(async () => ({})), { withToken: false }),
      unknown: await mainExit(stub(async () => { throw new Error('weird'); })),
      other: await mainExit(stub(async () => { throw oauthError('invalid_client'); })),
    };
    const want = {
      grant: failureClassToExitCode('auth_invalid_grant'),
      net: failureClassToExitCode('network_dns'),
      missing: failureClassToExitCode('auth_missing_credentials'),
      unknown: failureClassToExitCode('provider_error'),
      other: failureClassToExitCode('auth_invalid_client'),
    };
    if (JSON.stringify(results) === JSON.stringify(want)) pass(`main() returns the class-specific exit code (${JSON.stringify(results)})`);
    else fail(`main() exit codes ${JSON.stringify(results)} != ${JSON.stringify(want)}`);
  }
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
}
