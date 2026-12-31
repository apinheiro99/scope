// tests/support/gmail-fault-preload.mjs — TEST-ONLY fault injection for the real
// Gmail Intake child (Taiga SCOPE Story #131). Loaded with `--import` through
// NODE_OPTIONS by tests/support/gmail-fault-harness.ts; nothing in src/ knows it
// exists, and it does nothing unless SCOPE_FAULT_MODE is set.
//
// It acts at the HTTPS transport (node-fetch -> https.request, the path gaxios
// uses for the OAuth token refresh and every googleapis call), only for Google
// hostnames, so the real google-auth-library / googleapis / classifier code runs:
//   redirect  Google hosts -> http://127.0.0.1:$SCOPE_FAULT_PORT (scripted fake endpoint)
//   refuse    Google hosts -> 127.0.0.1:$SCOPE_FAULT_PORT where nothing listens (ECONNREFUSED)
//   dns       Google hosts -> a name under the reserved .invalid TLD (real getaddrinfo ENOTFOUND)
// Process-level faults (no network involved):
//   exit      process.exit($SCOPE_FAULT_EXIT) shortly after start (exit code outside the map)
//   sigkill   the child SIGKILLs itself shortly after start
//   crash     an uncaught exception outside every try/catch of the intake
import http from 'node:http';
import https from 'node:https';

// SCOPE_FAULT_MODE is a comma list: one network mode (redirect|refuse|dns) and/or one process mode (exit|sigkill|crash).
const modes = new Set((process.env.SCOPE_FAULT_MODE || '').split(',').filter(Boolean));
const mode = ['redirect', 'refuse', 'dns'].find((m) => modes.has(m));
const GOOGLE_HOSTS = new Set(['oauth2.googleapis.com', 'gmail.googleapis.com', 'www.googleapis.com']);
// How long after start a process fault fires. `crash` needs the intake past its imports (handlers installed), so tests raise it.
const AFTER_MS = Number(process.env.SCOPE_FAULT_AFTER_MS || 150);

if (modes.has('exit')) setTimeout(() => process.exit(Number(process.env.SCOPE_FAULT_EXIT || 77)), AFTER_MS);
if (modes.has('sigkill')) setTimeout(() => process.kill(process.pid, 'SIGKILL'), AFTER_MS);
// With a network mode the crash fires at the first Google request (the intake is certainly running); alone, on a timer.
let crashPending = modes.has('crash') && Boolean(['redirect', 'refuse', 'dns'].find((m) => modes.has(m)));
if (modes.has('crash') && !crashPending) setTimeout(() => { throw new Error('injected uncaught exception'); }, AFTER_MS);
if (mode) {
  const port = Number(process.env.SCOPE_FAULT_PORT);
  const original = https.request;
  https.request = function patchedRequest(...args) {
    let url;
    let options;
    let callback;
    if (typeof args[0] === 'string' || args[0] instanceof URL) {
      url = new URL(args[0]);
      options = typeof args[1] === 'object' && args[1] ? args[1] : {};
      callback = typeof args[1] === 'function' ? args[1] : args[2];
    } else {
      options = args[0] || {};
      callback = args[1];
      url = new URL(`https://${options.hostname || options.host}${options.path || '/'}`);
    }
    if (!GOOGLE_HOSTS.has(url.hostname)) return original.apply(this, args);
    if (crashPending) {
      crashPending = false;
      setImmediate(() => { throw new Error('injected uncaught exception'); });
    }

    if (mode === 'dns') {
      const target = new URL(url);
      target.hostname = 'gmail-fault.invalid';
      const { agent, ...rest } = options;
      return original.call(this, target.toString(), rest, callback);
    }
    const { agent, host, hostname, servername, ...rest } = options;
    return http.request(
      { ...rest, protocol: 'http:', hostname: '127.0.0.1', port, path: url.pathname + url.search, headers: { ...(rest.headers || {}), host: url.host } },
      callback,
    );
  };
}
