// tests/change-window-front-health.test.ts — Task #682: the thaw gate is functional health, not systemctl active.
import { pass, fail } from './helpers.mjs';
import { failedFrontProbes, FRONT_PROBES } from '../src/maintenance/front-health.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const fast = { attempts: 2, waitMs: 1 };
const answer = (map: Record<string, number | 'down'>) => async (url: string) => {
  const v = map[url];
  if (v === 'down' || v === undefined) throw new Error('ECONNREFUSED');
  return { status: v };
};
const healthy = Object.fromEntries(FRONT_PROBES.map((p) => [p.url, 200]));

check((await failedFrontProbes(FRONT_PROBES, answer(healthy), fast)).length === 0, 'API /health 200, MCP /health 200 and web reachable: thaw may restart writers');
const apiDown = await failedFrontProbes(FRONT_PROBES, answer({ ...healthy, [FRONT_PROBES[0].url]: 'down' }), fast);
check(apiDown.length === 1 && apiDown[0].unit === 'scope-observability-api', 'unit active but API unreachable: aborted before writers');
const mcp500 = await failedFrontProbes(FRONT_PROBES, answer({ ...healthy, [FRONT_PROBES[1].url]: 500 }), fast);
check(mcp500.length === 1 && mcp500[0].unit === 'scope-mcp' && mcp500[0].reason === 'http_500', 'MCP answering 500 is not healthy');
const web404 = await failedFrontProbes(FRONT_PROBES, answer({ ...healthy, [FRONT_PROBES[2].url]: 404 }), fast);
check(web404.length === 1 && web404[0].unit === 'scope-web', 'web page not reachable is not healthy');
let calls = 0;
const flaky = async (url: string) => { if (url === FRONT_PROBES[0].url && calls++ === 0) throw new Error('starting'); return { status: 200 }; };
check((await failedFrontProbes(FRONT_PROBES, flaky, fast)).length === 0, 'a unit still starting is retried before the gate decides');
