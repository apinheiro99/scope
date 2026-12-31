// tests/gmail/gmail-fault-process.test.ts — Gmail Intake fault injection, family "process"
// (Taiga SCOPE Story #131). Real intake child + real scheduler path + real API and Health
// derivation against a sandbox DB; Google is faked at the HTTPS transport. Scenarios and
// expectations live in tests/support/gmail-fault-matrix.ts.
//
// Run: node tests/run-suites.ts --only gmail/gmail-fault-process
import { runFamily } from '../support/gmail-fault-matrix.ts';

await runFamily('process');
