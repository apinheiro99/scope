// tests/gmail/gmail-fault-oauth-http.test.ts — Gmail Intake fault injection, family "oauth-http"
// (Taiga SCOPE Story #131). Real intake child + real scheduler path + real API and Health
// derivation against a sandbox DB; Google is faked at the HTTPS transport. Scenarios and
// expectations live in tests/support/gmail-fault-matrix.ts.
//
// Run: node tests/run-suites.ts --only gmail/gmail-fault-oauth-http
import { runFamily } from '../support/gmail-fault-matrix.ts';

await runFamily('oauth-http');
