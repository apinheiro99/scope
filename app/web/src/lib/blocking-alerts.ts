// The blocking alerts only the browser can tell: the API itself not answering, and the selected AI tool (checked by the web
// server). The rest of the list comes from the backend (screen "shell", src/lib/operational/blocking-alerts.ts).
import type { ObservabilityResult } from "./observability-result.ts";
import { TUNNEL_AGENT } from "./ai-queue.ts";

/** Mirror of BlockingAlert in src/lib/operational/blocking-alerts.ts. */
export type BlockingAlert = { id: string; what: string; why: string; href: string; label: string; renew?: boolean };

const HEALTH = "/observability/health";

/** The status read failed; `health` is the answer of the API's /health, which needs no database. */
export function apiAlert(error: string, health: ObservabilityResult<unknown>): BlockingAlert {
  if (error.includes("HTTP 403")) return { id: "host-refused", what: "SCOPE refuses this address", why: "The host is not on the allowed list, so no data loads. Open SCOPE by its allowed address.", href: "/", label: "Reload" };
  if (health.state !== "ok") return { id: "api-down", what: "SCOPE API is not responding", why: `No data loads (${error}).`, href: HEALTH, label: "Open Health" };
  if (error.includes("HTTP 503")) return { id: "maintenance", what: "SCOPE is in database maintenance", why: "No data loads until it finishes.", href: "/config", label: "See maintenance" };
  return { id: "database", what: "SCOPE cannot read its database", why: `The status could not be read (${error}).`, href: HEALTH, label: "Open Health" };
}

export function aiToolAlert(agent: string, tunnel: string | null, clis: { id: string; name: string; installed: boolean }[] | null): BlockingAlert | null {
  if (agent === TUNNEL_AGENT) {
    return tunnel && tunnel !== "on" ? { id: "tunnel-down", what: "ChatGPT tunnel is down", why: "It is the selected AI tool, so AI tasks do not run.", href: "/config#ai-tool", label: "Open AI tool" } : null;
  }
  const cli = clis?.find((c) => c.id === agent);
  return cli && !cli.installed ? { id: "ai-missing", what: `${cli.name} is not available on the server`, why: "It is the selected AI tool, so AI tasks do not run.", href: "/config#ai-tool", label: "Open AI tool" } : null;
}
