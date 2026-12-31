// tests/harness-sandbox-smoke.test.mjs — proves the Task #13 sandbox harness
// (createSandbox + sandboxHarnessEnv) resolves every isolated path under the
// OS temp dir and never under the repo's real app/data or app/reports.
import { tmpdir } from 'os';
import { resolve, sep } from 'path';
import { pass, fail, ROOT, createSandbox, releaseSandbox, sandboxHarnessEnv } from './helpers.mjs';

const sandbox = createSandbox('scope-harness-smoke-');
try {
  const env = sandboxHarnessEnv(sandbox);
  const realDataDir = resolve(ROOT, 'data') + sep;
  const realReportsDir = resolve(ROOT, 'reports') + sep;
  const tmpRoot = resolve(tmpdir()) + sep;

  for (const [key, value] of Object.entries(env)) {
    const resolved = resolve(value) + (value.endsWith(sep) ? '' : '');
    const underTmp = (resolve(value) + sep).startsWith(tmpRoot) || resolve(value).startsWith(resolve(sandbox));
    const underRealData = resolved.startsWith(realDataDir) || resolved === resolve(ROOT, 'data');
    const underRealReports = resolved.startsWith(realReportsDir) || resolved === resolve(ROOT, 'reports');

    if (underRealData || underRealReports) {
      fail(`sandboxHarnessEnv().${key} resolves under real repo data (${value}) — must never touch app/data or app/reports`);
    } else if (!underTmp) {
      fail(`sandboxHarnessEnv().${key} (${value}) does not resolve under the sandbox/OS temp dir`);
    } else {
      pass(`sandboxHarnessEnv().${key} resolves inside the sandbox, outside real repo data`);
    }
  }
} finally {
  releaseSandbox(sandbox);
}
