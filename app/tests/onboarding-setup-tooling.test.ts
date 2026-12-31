// tests/onboarding-setup-tooling.test.ts — Taiga SCOPE Task #687 (Story #680): the repo-owned installer of the onboarding
// supervisor generates a deterministic unit that follows the one supervision idiom of the other daemons. Pure: no systemctl, no
// file written outside a throw-away HOME; importing the script performs no install (main guard).
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { unitContents } from '../scripts/setup-onboarding-orchestrator.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const home = mkdtempSync(join(tmpdir(), 'scope-setup-onboarding-'));
const before = process.env.HOME;
process.env.HOME = home;
try {
  const a = unitContents('/usr/bin/node', '/opt/scope/app');
  check(a === unitContents('/usr/bin/node', '/opt/scope/app'), 'generation is deterministic (idempotent install: rewriting changes nothing)');
  check(a.includes('WorkingDirectory=/opt/scope/app') && a.includes('ExecStart=/usr/bin/node --require /opt/scope/app/node_modules/tsx/dist/preflight.cjs'),
    'the unit is built from the supplied node binary and app root, not from the host');
  check(a.includes('src/onboarding-orchestrator-run.ts --loop --interval-seconds 60'), 'ExecStart runs the long-lived loop entry point');
  check(a.includes('src/log-capture.ts onboarding-orchestrator scope-onboarding.service'), 'output goes through the shared log capture like every daemon');
  check(/^KillSignal=SIGTERM$/m.test(a) && /^TimeoutStopSec=120$/m.test(a), 'graceful drain: SIGTERM and a bounded stop timeout');
  check(/^Restart=always$/m.test(a) && /^RestartSec=30$/m.test(a), 'Restart=always is only the crash safety net (the loop itself stays alive while idle)');
  check(/^WantedBy=default\.target$/m.test(a) && !/^Type=oneshot/m.test(a), 'long-lived service enabled in default.target, never a oneshot/timer poller');
  check(!existsSync(join(home, '.config', 'systemd')), 'importing the installer wrote nothing under HOME (main guard)');
} finally {
  if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
  rmSync(home, { recursive: true, force: true });
}
