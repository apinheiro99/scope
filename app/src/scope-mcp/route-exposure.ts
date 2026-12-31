// route-exposure.ts — the ONE decision, per SCOPE API route, of whether agents can reach it through the MCP.
// The HTTP client denies every route that is not exposed here, and tests/scope-mcp-parity.test.ts fails when the API gains a
// route without an entry or when an entry names a tool that does not exist. Tool code never holds a second list.

export type RouteExposure = { tools: readonly string[] } | { excluded: string };

const by = (...tools: string[]): RouteExposure => ({ tools });
const excluded = (reason: string): RouteExposure => ({ excluded: reason });

/**
 * Functions of the web app's own server (web/src/app/api) that the MCP does not offer. A web route that is absent here must
 * forward to the SCOPE API, where ROUTE_EXPOSURE decides.
 */
export const WEB_ONLY_EXCLUDED: Readonly<Record<string, string>> = {
  browser: "the person's own view of SCOPE's browser, their mouse and keyboard; an agent drives it with the scope_browser_* tools",
  apply: "drives a browser form that the person must check and submit themselves",
  assistant: "starts an AI CLI on the person's own account; the connected agent is already the assistant",
  run: "queues AI work from the web pages; an agent takes it with scope_claim_ai_work",
  "explore/ai": "queues a search from the web page and waits for its result; an agent takes it with scope_claim_ai_work",
  "explore": "a one-off scan that streams for minutes, longer than a tool call; scheduled sources collect postings",
  "explore/add": "only saves the results of the interactive scan above",
  "portals/verify": "probes every company's careers page for up to two minutes, longer than a tool call",
  clis: "lists the AI CLIs installed on the server, only for the web app to start them",
  cv: "reads and writes the full resume text, which is personal; done by the person on the CV page",
  "cv-pdf": "returns the full resume as a file",
  "cv/ingest": "takes the person's resume file",
  memory: "notes of the web app's own assistant; a connected agent keeps its own memory",
  inbox: "served by scope_list_postings",
  pipeline: "served by scope_list_applications",
  logo: "image proxy for the web pages",
  "runs/save": "the web app's log of its own AI runs",
  tunnel: "tells the web page whether the ChatGPT tunnel is up; an agent that reaches the MCP through it already knows",
  version: "served by scope_status",
};

/** Key: "METHOD /path/:param", spelled as the route is registered in src/observability-api. */
export const ROUTE_EXPOSURE: Readonly<Record<string, RouteExposure>> = {
  "GET /ai-queue": by("scope_list_ai_queue"),
  "GET /ai-queue/:id": excluded("the list and the claim give what an agent needs"),
  "PUT /ai-queue/agent": excluded("the person picks the AI tool on the Config page"),
  "POST /ai-queue": excluded("the panel adds work to the queue"),
  "POST /ai-queue/claim": by("scope_claim_ai_work"),
  "POST /ai-queue/:id/progress": excluded("live steps of a run the web server starts"),
  "POST /ai-queue/:id/answer": by("scope_return_ai_work"),
  "POST /ai-queue/:id/finish": by("scope_fail_ai_work"),
  "DELETE /ai-queue/:id": excluded("the person removes items on the Queue page"),
  "DELETE /ai-queue": excluded("the person clears the Queue page"),
  "POST /ai-queue/interrupted": excluded("the web server closes what its restart cut short"),
  "GET /health": by("scope_status"),
  "GET /meta": by("scope_status"),
  "GET /openapi.json": excluded("documentation of the HTTP API; agents read the MCP tool schemas"),
  "GET /screens/:screen": by("scope_overview"),

  "GET /postings": by("scope_list_postings"),
  "POST /postings": by("scope_add_posting"),
  "GET /postings/summary": by("scope_postings_summary"),
  "GET /postings/inbox": excluded("unpaged feed of the web Inbox (megabytes); scope_list_postings serves the same rows in pages"),
  "GET /postings/:id": by("scope_get_posting"),
  "GET /ranking": by("scope_list_ranking"),
  "GET /ranking/:postingId": by("scope_get_posting_match"),
  "GET /ranking/summary": by("scope_ranking_summary"),
  "GET /browser/state": by("scope_browser_state"),
  "GET /browser/snapshot": by("scope_browser_snapshot"),
  "GET /browser/screenshot": by("scope_browser_screenshot"),
  "POST /browser/actions/:action": by(
    "scope_browser_open", "scope_browser_back", "scope_browser_click", "scope_browser_type", "scope_browser_select", "scope_browser_check", "scope_browser_press", "scope_browser_scroll", "scope_browser_wait", "scope_browser_tab", "scope_browser_attach_resume", "scope_browser_ask_human",
  ),
  "GET /resumes": by("scope_list_resumes"),
  "GET /resumes/:id": excluded("returns the full resume text, which is personal; agents get names, versions and progress"),
  "POST /resumes": excluded("carries the full resume text; done by the person on the CV page"),
  "PATCH /resumes/:id": excluded("carries the full resume text; done by the person on the CV page"),
  "POST /resumes/sync": excluded("internal call of the web app after it writes cv.md"),
  "POST /resumes/:id/activate": excluded("which resume is active is the person's choice, made on the CV page"),
  "GET /rank-runs": by("scope_rank_runs"),
  "GET /applications": by("scope_list_applications"),
  "PATCH /applications/:number/status": by("scope_set_application_status"),
  "DELETE /applications/:number": by("scope_delete_application"),

  "GET /followups": by("scope_followups"),
  "POST /followups": by("scope_log_followup"),
  "DELETE /followups/:num": by("scope_delete_followup"),
  "POST /followups/pins/:appNum": by("scope_pin_followup_date"),
  "DELETE /followups/pins/:appNum": by("scope_unpin_followup_date"),
  "GET /followups/cadence": by("scope_followup_cadence"),
  "PATCH /followups/cadence": by("scope_update_followup_cadence"),

  "PATCH /profile": by("scope_update_profile"),
  "PATCH /portals/search-filters": by("scope_update_search_filters"),
  "GET /doctor": by("scope_setup_check"),
  "GET /whats-new": by("scope_whats_new"),
  "GET /logs/:component": by("scope_component_log"),
  "GET /log-files/:name": excluded("the raw-file view of the Logs screen; scope_component_log serves the events"),

  "GET /sources": by("scope_sources_summary"),
  "GET /sources/candidates": by("scope_source_candidates"),
  "POST /sources/disable-dead": excluded("a button of the Health screen; the person decides to turn job boards off"),
  "GET /recipes": by("scope_recipes"),
  "GET /recipes/metrics": by("scope_recipe_metrics"),

  "GET /retrieval-retry/summary": by("scope_retrieval_queue_summary"),
  "GET /retrieval-retry/items": by("scope_retrieval_queue_items"),
  "GET /retrieval-retry/rechecks": by("scope_posting_rechecks"),
  "POST /retrieval-retry/rechecks": by("scope_request_posting_recheck"),
  "GET /retrieval-retry/expired-rechecks": by("scope_expired_rechecks"),
  "GET /retrieval-retry/revalidations": by("scope_revalidations"),
  "GET /retrieval-retry/auto-delete": by("scope_expiry_report"),
  "POST /retrieval-retry/retry-now": by("scope_retry_postings_now"),
  "POST /retrieval-retry/send-to-onboarding": by("scope_send_to_onboarding"),
  "POST /retrieval-retry/delete": by("scope_delete_postings"),
  "GET /retrieval-retry/settings": by("scope_config"),
  "PATCH /retrieval-retry/settings": by("scope_update_retrieval_policy"),

  "GET /onboarding": by("scope_onboarding"),
  "GET /onboarding/queues/:kind": by("scope_onboarding_queue"),
  "GET /onboarding/workers": by("scope_onboarding_workers"),
  "GET /onboarding/events": by("scope_onboarding_events"),
  "GET /onboarding/pool": by("scope_onboarding_pool"),
  "GET /onboarding/pool/settings": by("scope_config"),
  "PATCH /onboarding/pool/settings": by("scope_update_worker_limits"),
  "GET /onboarding/strategy-catalog": by("scope_onboarding_strategy_catalog"),
  "GET /onboarding/lane-catalog": by("scope_onboarding_lane_catalog"),
  "GET /onboarding/unresolved": by("scope_onboarding_unresolved"),
  "POST /onboarding/lanes/:lane/strategy": by("scope_submit_lane_strategy"),
  "POST /onboarding/lanes/:lane/revalidate": by("scope_revalidate_lane"),
  "DELETE /onboarding/lanes/:lane": by("scope_delete_lane"),
  "POST /onboarding/run": by("scope_run_onboarding"),
  "GET /onboarding/observability/summary": by("scope_onboarding_observability_summary"),
  "GET /onboarding/observability/series": by("scope_onboarding_observability_series"),
  "GET /onboarding/observability/lanes": by("scope_onboarding_observability_lanes"),
  "GET /onboarding/observability/alerts": by("scope_onboarding_observability_alerts"),

  "GET /pipeline/components": by("scope_pipeline_components"),
  "GET /schedulers": by("scope_schedulers"),
  "GET /schedulers/:name": by("scope_get_scheduler"),
  "PATCH /schedulers/:name": by("scope_update_scheduler"),
  "GET /runtime-control": by("scope_runtime_control"),
  "GET /runtime-control/modules": excluded("subset of GET /runtime-control"),
  "GET /runtime-control/modules/:key": excluded("subset of GET /runtime-control"),
  "GET /runtime-control/control-plane": excluded("subset of GET /runtime-control"),
  "POST /runtime-control/start": by("scope_start"),
  "POST /runtime-control/stop": by("scope_stop"),
  "GET /system/settings": by("scope_config", "scope_onboarding_observability_config"),
  "PATCH /system/settings": by("scope_update_system_settings"),

  "GET /maintenance": by("scope_maintenance_status"),
  "PATCH /maintenance/settings": by("scope_update_backup_settings"),
  "GET /maintenance/backups": by("scope_list_backups"),
  "POST /maintenance/backups": by("scope_create_backup"),
  "POST /maintenance/restore": excluded("replaces the whole database and cannot be undone; done by a person in the web Config page"),
  "POST /maintenance/recover": excluded("settles a crashed restore; done by a person in the web Config page"),

  "POST /integrations/gmail/oauth/start": excluded("Google consent needs the person's own browser"),
  "POST /integrations/gmail/oauth/complete": excluded("carries a Google authorization code, which must not pass through an agent"),
};

const ROUTES = Object.entries(ROUTE_EXPOSURE).map(([key, exposure]) => {
  const [method, path] = key.split(" ");
  return { method, path, pattern: new RegExp(`^${path.replace(/:[a-z]+/gi, "[^/]+")}$`), exposure };
});

/** Deny by default. A literal route wins over a parameter one, so `/postings/inbox` is never read as `/postings/:id`. */
export function isExposed(method: string, path: string): boolean {
  const candidates = ROUTES.filter((r) => r.method === method);
  const route = candidates.find((r) => r.path === path) ?? candidates.find((r) => r.pattern.test(path));
  return route !== undefined && "tools" in route.exposure;
}
