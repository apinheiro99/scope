// src/maintenance/front-health.ts — Taiga SCOPE Task #682: functional health of the FRONT after a thaw start. `systemctl is-active`
// is not a health check: the API must answer /health 200, the MCP server its own /health 200 and the web a reachable page.
export interface FrontProbe { unit: string; url: string }
export const FRONT_PROBES: FrontProbe[] = [
  { unit: "scope-observability-api", url: "http://127.0.0.1:4310/health" },
  { unit: "scope-mcp", url: "http://127.0.0.1:4311/health" },
  { unit: "scope-web", url: "http://127.0.0.1:3000/" },
];

/** Returns the units whose probe did not answer 2xx/3xx (the web root redirects; its first render is slow) within the retries; empty = functionally healthy. */
export async function failedFrontProbes(
  probes: FrontProbe[], fetcher: (url: string) => Promise<{ status: number }> = (u) => fetch(u, { redirect: "manual", signal: AbortSignal.timeout(15000) }),
  opts: { attempts?: number; waitMs?: number } = {},
): Promise<{ unit: string; reason: string }[]> {
  const attempts = opts.attempts ?? 10, waitMs = opts.waitMs ?? 2000;
  const failed: { unit: string; reason: string }[] = [];
  for (const p of probes) {
    let reason = "no_attempt";
    let ok = false;
    for (let i = 0; i < attempts && !ok; i++) {
      try {
        const r = await fetcher(p.url);
        if (r.status >= 200 && r.status < 400) ok = true; else reason = `http_${r.status}`;
      } catch (e) { reason = `unreachable:${(e as Error).message.slice(0, 60)}`; }
      if (!ok && i < attempts - 1) await new Promise((res) => setTimeout(res, waitMs));
    }
    if (!ok) failed.push({ unit: p.unit, reason });
  }
  return failed;
}
