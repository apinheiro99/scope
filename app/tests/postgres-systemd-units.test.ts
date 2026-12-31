// The PostgreSQL runtime units must survive a slow database start after a reboot. Pure: systemctl is stubbed and the
// installer writes only under a throw-away XDG_CONFIG_HOME.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const app = join(import.meta.dirname, '..');
const home = mkdtempSync(join(tmpdir(), 'scope-postgres-units-'));
try {
  writeFileSync(join(home, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  execFileSync('bash', [join(app, 'scripts/postgres/install-systemd-runtime.sh')], {
    env: { ...process.env, XDG_CONFIG_HOME: home, PATH: `${home}:${process.env.PATH}` },
  });
  const dropin = readFileSync(join(home, 'systemd/user/scope-rank.service.d/postgres.conf'), 'utf8');
  check(/^Wants=scope-postgres\.service$/m.test(dropin) && /^After=scope-postgres\.service$/m.test(dropin) && !/^Requires=/m.test(dropin),
    'workers are ordered after PostgreSQL without failing when its start fails');

  const unit = readFileSync(join(home, 'systemd/user/scope-postgres.service'), 'utf8');
  const wait = Number(/SCOPE_POSTGRES_WAIT_SECONDS:-(\d+)/.exec(readFileSync(join(app, 'scripts/postgres/local-postgres.sh'), 'utf8'))?.[1]);
  const timeout = Number(/^TimeoutStartSec=(\d+)$/m.exec(unit)?.[1]);
  check(wait >= 600 && timeout > wait, 'the health wait covers crash recovery and systemd does not cut it short');
} finally {
  rmSync(home, { recursive: true, force: true });
}
