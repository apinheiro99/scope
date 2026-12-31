// server.ts — Story #235 Task #237: minimal Fastify/TypeScript API shell.
// Mostly read-only, but PATCH /schedulers/:name is a real write endpoint
// (Taiga #349) that changes scheduler_jobs — gated behind the same
// origin-guard as every other route (Taiga SCOPE Story #8 / Task #33).
import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkRequest, parseAllowedHosts, isLoopbackHost } from "../../web/src/lib/origin-guard.ts";
import { schedulersRoutes } from "./routes/schedulers.ts";
import { runtimeControlRoutes } from "./routes/runtime-control.ts";
import { sourcesRoutes } from "./routes/sources.ts";
import { rankRunsRoutes } from "./routes/rank-runs.ts";
import { postingsRoutes } from "./routes/postings.ts";
import { rankingRoutes } from "./routes/ranking.ts";
import { browserRoutes } from "./routes/browser.ts";
import { resumeUpload } from "../resume-match/resume-pdf.ts";
import { ResumeStore } from "../resume-match/resume-store.ts";
import { resumesRoutes, type ResumesRoutesOptions } from "./routes/resumes.ts";
import { applicationsRoutes } from "./routes/applications.ts";
import { aiQueueRoutes } from "./routes/ai-queue.ts";
import { trackerRoutes } from "./routes/tracker.ts";
import { followupsRoutes } from "./routes/followups.ts";
import { setupRoutes } from "./routes/setup.ts";
import { activityRoutes } from "./routes/activity.ts";
import { pipelineComponentsRoutes } from "./routes/pipeline-components.ts";
import { maintenanceRoutes } from "./routes/maintenance.ts";
import { systemSettingsRoutes } from "./routes/system-settings.ts";
import { retrievalRetryRoutes } from "./routes/retrieval-retry.ts";
import { onboardingRoutes } from "./routes/onboarding.ts";
import { recipesRoutes } from "./routes/recipes.ts";
import { startBackupScheduler } from "../maintenance/schedule.ts";
import { getBackupSettingsAsync } from "../../lib/runtime-settings-store.ts";
import { beginRequest, DbFencedError, endRequest, fencedByAnotherProcess, getDriver, startFenceWatcher } from "./db.ts";
import { runtimeDatabaseTarget } from "../db/driver.ts";
import { maintenanceFenceActive, readFence } from "../maintenance/state.ts";
import { apiLogger, logApiEvent, refreshLoggingPolicyAndPrune, LOG_POLICY_REFRESH_MS } from "./logging.ts";
import { uptimeSeconds, version } from "./process-info.ts";
import { screenSnapshotRoutes } from "./routes/screens.ts";
import { hostRuntimeControlAtBoot } from "./runtime-control-host.ts";
import { gmailOAuthRoutes, type GmailOAuthRoutesOptions } from "./routes/gmail-oauth.ts";


// Loopback by default (Taiga SCOPE Story #8 / Task #33, ADR-0036) — the web
// dashboard reaches this through its own server-side proxy (see
// web/next.config.mts), never directly from the browser, so it never needs
// to be LAN-reachable. Still configurable for a deliberate opt-in.
const BIND_HOST = process.env.OBSERVABILITY_API_HOST || "127.0.0.1";
// The guard's Host-allowlist layer (F2) assumes the Host header reflects the
// socket the request actually arrived on. That assumption breaks under the
// dashboard's own proxy (Next's built-in rewrites() forwards the browser's
// original Host verbatim rather than rewriting it to this server's
// authority — confirmed in Task #33's validation), which would otherwise
// reject every legitimate proxied request. When BIND_HOST is verified
// loopback, the socket bind itself already proves F2 (LAN unreachability),
// so the Host layer is redundant here and is skipped; only Origin/
// Sec-Fetch-Site (F1, drive-by from a local browser tab) still applies.
const TRUST_HOST_BINDING = isLoopbackHost(BIND_HOST);

export function buildServer(opts: { gmailOAuth?: GmailOAuthRoutesOptions; resumes?: ResumesRoutesOptions } = {}): FastifyInstance {
  // Route errors go through app.log.error into logs/observability-api-*.jsonl (see ./logging.ts); request lines stay off.
  const app = Fastify({ loggerInstance: apiLogger, disableRequestLogging: true });

  // Origin guard (Taiga SCOPE Story #8 / Task #33, ADR-0036): this API is
  // normally reached through the web dashboard's own Next.js server proxy
  // (see web/next.config.mts rewrites()), which forwards the browser's
  // original Sec-Fetch-Site/Origin/Host headers untouched, so a legitimate
  // dashboard request still passes this guard (see TRUST_HOST_BINDING above
  // for why the Host layer is skipped here). A page fetching this port
  // directly (drive-by CSRF, since it binds to loopback by default and any
  // local browser tab can reach loopback) is rejected before touching a
  // route handler — including the write endpoint below.
  app.addHook("onRequest", (req, reply, done) => {
    const decision = checkRequest({
      secFetchSite: req.headers["sec-fetch-site"] as string | undefined,
      origin: req.headers.origin as string | undefined,
      host: req.headers.host,
      allowedHosts: parseAllowedHosts(process.env.OBSERVABILITY_API_ALLOWED_HOSTS),
      trustHostBinding: TRUST_HOST_BINDING,
      forwardedHost: req.headers["x-forwarded-host"] as string | undefined,
    });
    if (!decision.ok) {
      reply.code(decision.status).send({ status: "error", reason: decision.reason });
      return;
    }
    // Reflect the allowed origin back instead of `*` — only a request that
    // already passed the guard above reaches this line.
    if (req.headers.origin) {
      reply.header("Access-Control-Allow-Origin", req.headers.origin);
      reply.header("Vary", "Origin");
    }
    done();
  });

  // Request accounting for the idle release of the database connection (Task #763): never release under a request in flight.
  app.addHook("onRequest", (_req, reply, done) => {
    beginRequest();
    reply.raw.once("close", endRequest);
    done();
  });

  // While a restore replaces the database, nothing but the maintenance routes may touch it.
  app.addHook("onRequest", (req, reply, done) => {
    const url = req.url.split("?")[0];
    if (url.startsWith("/maintenance") || url === "/health" || url === "/runtime-control/control-plane") return done();
    const fence = readFence();
    if (fence.active && (fence.lock?.kind === "restore" || fence.stale)) {
      reply.code(503).send({ status: "error", reason: "the database is being restored; try again when it finishes" });
      return;
    }
    // A backup run by another process (a CLI) needs this API to hold no connection: answer without touching the database.
    if (fencedByAnotherProcess()) {
      reply.code(503).send({ status: "error", reason: "database maintenance is in progress; try again when it finishes" });
      return;
    }
    done();
  });

  app.get("/health", async () => ({ status: "ok", data: { uptimeSeconds: uptimeSeconds(), version: process.env.SCOPE_VERSION || null } }));

  app.get("/meta", async () => ({
    status: "ok",
    data: { name: "scope-observability-api", version: version(), now: new Date().toISOString() },
  }));

  app.get("/openapi.json", async (_req, reply) => {
    const spec = readFileSync(path.join(import.meta.dirname, "openapi.json"), "utf8");
    reply.type("application/json");
    return spec;
  });

  app.register(schedulersRoutes);
  app.register(runtimeControlRoutes);
  app.register(sourcesRoutes);
  app.register(rankRunsRoutes);
  app.register(postingsRoutes);
  app.register(rankingRoutes);
  app.register(resumesRoutes, opts.resumes ?? {});
  app.register(browserRoutes, { resume: (id) => resumeUpload(new ResumeStore(getDriver()), id) });
  app.register(applicationsRoutes);
  app.register(aiQueueRoutes);
  app.register(trackerRoutes);
  app.register(followupsRoutes);
  app.register(setupRoutes);
  app.register(activityRoutes);
  app.register(pipelineComponentsRoutes);
  app.register(maintenanceRoutes);
  app.register(systemSettingsRoutes);
  app.register(retrievalRetryRoutes);
  app.register(onboardingRoutes);
  app.register(recipesRoutes);
  app.register(screenSnapshotRoutes);
  app.register(gmailOAuthRoutes, opts.gmailOAuth ?? {});

  return app;
}

async function main() {
  const app = buildServer();
  const port = Number(process.env.OBSERVABILITY_API_PORT || 4310);
  await app.listen({ port, host: BIND_HOST });
  const dbTarget = runtimeDatabaseTarget();
  logApiEvent("api.started", "INFO", `observability api listening on ${BIND_HOST}:${port} (pid ${process.pid})`, { status: "started" });
  // Live logging policy + retention for this process's log files (the API also owns the maintenance log's retention).
  await refreshLoggingPolicyAndPrune(dbTarget);
  setInterval(() => void refreshLoggingPolicyAndPrune(dbTarget), LOG_POLICY_REFRESH_MS).unref();
  // Joins the maintenance drain: releases the PostgreSQL pool while another process holds the fence (Issue #347), and while idle (Task #763).
  startFenceWatcher();
  // Task #773: a Stop caught mid-way (or left failed by the old drain timeout) resumes its observation and converges without operator replay.
  void hostRuntimeControlAtBoot(getDriver);
  // The daily database backup runs here: this process stays up while schedulers and jobs are fenced.
  startBackupScheduler({
    getSettings: () => getBackupSettingsAsync(getDriver()),
    dbPath: dbTarget,
    fenceActive: () => maintenanceFenceActive(),
    onError: (err) => {
      if (err instanceof DbFencedError) return; // another process holds the fence: the tick simply waits for the next one
      console.error("[backup-scheduler]", err);
      logApiEvent("backup.scheduler.error", "ERROR", "scheduled backup failed", { status: "failed", error: err });
    },
  });
}

// Only auto-start when run directly (tsx src/observability-api/server.ts),
// never when imported by tests.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    logApiEvent("api.fatal", "CRITICAL", "observability api failed to start or crashed", { status: "failed", error: err });
    process.exit(1);
  });
}
