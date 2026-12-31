import { runtimeDatabaseTarget } from "../../db/driver.ts";
// routes/onboarding.ts — Onboarding visibility and the governed Re-evaluate action (Taiga SCOPE Story #611 / #614).
// GET  /onboarding                 scopes, registry state, held counts, eligible-vs-held totals (read-only).
// (the manual per-posting recheck request and its case list moved to the Retrieval domain: POST/GET /retrieval-retry/rechecks, Task #786 / Issue #821)
// (the case LIST moved to the Retrieval domain: GET /retrieval-retry/rechecks, Task #786 / Issue #821; GET /onboarding/reevaluations was removed)
// POST /onboarding/run            advances ONE orchestrator step of a known provider lane (202; the checkpoint lives in lane_discovery_runs/steps).
// GET  /onboarding/queues/:kind  Execution|Discovery|Heavy Retrieval|Delayed Retry posting-level read models, keyset-paged (?limit&cursor&lane&family).
// GET  /onboarding/workers      four specialized stable-slot worker read models with backend-owned state; queue/backlog truth stays in /queues.
// POST /onboarding/lanes/:lane/revalidate | DELETE /onboarding/lanes/:lane  the two approved Catalog actions over lane-lifecycle (Task #787; no MCP write tool).
// GET  /onboarding/lane-catalog   the canonical Lane Strategy Catalog read model, one row per lane (Task #787); ?lifecycle&unresolved&lane&search&family&strategyKind&sort&dir&limit&cursor (Task #888, backend-owned, read-pure).
// GET  /onboarding/unresolved[?lane]  Unresolved lanes with sample postings/evidence and prior Strategy attempts; POST /onboarding/lanes/:lane/strategy {spec}: ONE validated declarative Strategy, the next one Discovery tries (Task #893; no worker, no promotion).
// GET  /onboarding/strategy-catalog  supporting panel (Task #692; Providers & Boards and Lane Throttling removed in Task #786).
// GET|PATCH /onboarding/pool/settings  the four specialized worker maxima; applies on the next pool pass (ADR-0093).
// GET  /onboarding/pool           four-class capacity/claim view: independent maxima, active/dispatching/free, supervisor and maintenance ownership.
// GET  /onboarding/observability/summary|series|lanes|alerts  bounded historical read models of the persisted metric history (Task #726, Story #717); read-only, invalid input is a 400.
// The route holds no rule; settlement runs on the governed retrieval completion (Task #786 / Issue #821), never on a GET.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { readFence } from "../../maintenance/state.ts";
import { getOnboardingOverviewAsync } from "../../lib/read/onboarding.ts";
import { requestOnboardingStep } from "../../onboarding-run-action.ts";
import { getPoolView } from "../../onboarding-pool-view.ts";
import { DEFAULT_WORKER_MAX, MAX_WORKERS_PER_CLASS, MIN_WORKERS_PER_CLASS, readOnboardingWorkerMaxima, setOnboardingWorkerMaxima } from "../../onboarding-worker-policy.ts";
import { maintenanceFenceActive } from "../../maintenance/state.ts";
import { getPoolWorkers } from "../../onboarding-pool-workers.ts";
import { readStrategyCatalog } from "../../onboarding-support-panels.ts";
import { CatalogQueryError, readLaneCatalog } from "../../lane-catalog-read.ts";
import { readUnresolvedLanes, submitLaneStrategy } from "../../lane-strategy-submission.ts";
import { deleteLane, revalidateLane } from "../../lane-lifecycle.ts";
import { getLane } from "../../lane-strategy-catalog.ts";
import { LaneInvariantError } from "../../lane-strategy-router.ts";
import { QUEUE_KINDS, readQueue, type QueueKind } from "../../onboarding-queues.ts";
import { ObservabilityQueryError, parseMetric, parseRange, readAlerts, readLanes, readSeries, readSummary, type RangeQuery } from "../../onboarding-observability-read.ts";
import { OnboardingEventsQueryError, readOnboardingEvents } from "../../onboarding-events-read.ts";

export async function onboardingRoutes(app: FastifyInstance) {
  app.get("/onboarding", async (_req, reply) => {
    try {
      return { status: "ok", data: await getOnboardingOverviewAsync(getDriver()) };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "onboarding state unreadable" };
    }
  });

  app.get("/onboarding/queues/:kind", async (req, reply) => {
    const { kind } = req.params as { kind: string };
    if (!(QUEUE_KINDS as readonly string[]).includes(kind)) {
      reply.code(400);
      return { status: "error", reason: `kind must be one of ${QUEUE_KINDS.join(", ")}` };
    }
    const q = req.query as { limit?: string; cursor?: string; lane?: string; family?: string; sort?: string; dir?: string };
    try {
      const data = await readQueue(getDriver(), kind as QueueKind, new Date().toISOString(), {
        limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor, lane: q.lane, family: q.family, sort: q.sort, dir: q.dir });
      return { status: "ok", data };
    } catch (e) {
      if (e instanceof Error && (e.message === "invalid cursor" || e.message === "invalid sort")) { reply.code(400); return { status: "error", reason: e.message }; }
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "onboarding queue unreadable" };
    }
  });

  app.get("/onboarding/workers", async (_req, reply) => {
    try {
      return { status: "ok", data: await getPoolWorkers(getDriver(), new Date().toISOString()) };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "onboarding workers unreadable" };
    }
  });

  // Bounded diagnostic transition stream: reads the existing redacted structured logs through logger.ts, never scheduler state.
  app.get("/onboarding/events", async (req, reply) => {
    try { return { status: "ok", data: readOnboardingEvents(req.query as Record<string, unknown>) }; }
    catch (e) {
      if (e instanceof OnboardingEventsQueryError) { reply.code(e.status); return { status: "error", reason: e.message }; }
      app.log.error(e); reply.code(500); return { status: "error", reason: "onboarding events unreadable" };
    }
  });

  const panel = (path: string, read: (nowIso: string, q: Record<string, string | undefined>) => Promise<unknown>, what: string) =>
    app.get(path, async (req, reply) => {
      try {
        return { status: "ok", data: await read(new Date().toISOString(), req.query as Record<string, string | undefined>) };
      } catch (e) {
        app.log.error(e);
        reply.code(500);
        return { status: "error", reason: `${what} unreadable` };
      }
    });
  panel("/onboarding/strategy-catalog", (now) => readStrategyCatalog(getDriver(), now), "strategy catalog");
  app.get("/onboarding/lane-catalog", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    try {
      return { status: "ok", data: await readLaneCatalog(getDriver(), new Date().toISOString(), {
        lifecycle: q.lifecycle, unresolved: q.unresolved, lane: q.lane, search: q.search, family: q.family,
        strategyKind: q.strategyKind, sort: q.sort, dir: q.dir, limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: q.cursor }) };
    } catch (e) {
      if (e instanceof CatalogQueryError) { reply.code(400); return { status: "error", reason: e.message }; }
      app.log.error(e); reply.code(500); return { status: "error", reason: "lane strategy catalog unreadable" };
    }
  });
  // Strategy submission (Task #893): thin HTTP over lane-strategy-submission.ts. Validation stays in the recipe owner; nothing here runs a worker.
  app.get("/onboarding/unresolved", async (req, reply) => {
    const lane = (req.query as { lane?: string }).lane;
    try { return { status: "ok", data: await readUnresolvedLanes(getDriver(), lane) }; }
    catch (e) { app.log.error(e); reply.code(500); return { status: "error", reason: "unresolved lanes unreadable" }; }
  });
  app.post("/onboarding/lanes/:lane/strategy", async (req, reply) => {
    if (readFence().active) { reply.code(423); return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" }; }
    const lane = (req.params as { lane?: unknown }).lane;
    const b = (req.body ?? {}) as { spec?: unknown; requestedBy?: unknown };
    if (typeof lane !== "string" || !lane.trim() || lane.length > 200 || !b.spec || typeof b.spec !== "object" || Array.isArray(b.spec)) { reply.code(400); return { status: "error", reason: "a lane and a spec object are required" }; }
    const by = typeof b.requestedBy === "string" && b.requestedBy.trim() && b.requestedBy.length <= 100 ? b.requestedBy.trim() : "api";
    const r = await submitLaneStrategy(getDriver(), lane.trim(), b.spec, by, new Date().toISOString());
    if (r.ok) return { status: "ok", data: r };
    reply.code(r.error === "lane_not_found" ? 404 : r.error === "strategy_already_failed" ? 409 : 400);
    return { status: "error", reason: r.error };
  });
  // Lane actions (Task #787): thin wrappers over the canonical owner operations of lane-lifecycle.ts. Nothing is decided here.
  const laneParam = (req: { params: unknown }): string | null => {
    const lane = (req.params as { lane?: unknown }).lane;
    return typeof lane === "string" && lane.trim() && lane.length <= 200 ? lane.trim() : null;
  };
  app.post("/onboarding/lanes/:lane/revalidate", async (req, reply) => {
    const lane = laneParam(req);
    if (!lane) { reply.code(400); return { status: "error", reason: "lane must be a non-empty string" }; }
    if (readFence().active) { reply.code(423); return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" }; }
    if (!(await getLane(getDriver(), lane))) { reply.code(404); return { status: "error", reason: "lane_not_found" }; }
    try {
      const entry = await revalidateLane(getDriver(), lane, { reason: "revalidate_requested" });
      return { status: "ok", data: { lane: entry.lane, lifecycle: entry.lifecycle } };
    } catch (e) {
      if (e instanceof LaneInvariantError) { reply.code(409); return { status: "error", reason: e.message }; }
      app.log.error(e); reply.code(500); return { status: "error", reason: "revalidate failed" };
    }
  });
  app.delete("/onboarding/lanes/:lane", async (req, reply) => {
    const lane = laneParam(req);
    if (!lane) { reply.code(400); return { status: "error", reason: "lane must be a non-empty string" }; }
    if (readFence().active) { reply.code(423); return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" }; }
    try {
      if (!(await deleteLane(getDriver(), lane))) { reply.code(404); return { status: "error", reason: "lane_not_found" }; }
      return { status: "ok", data: { lane, deleted: true } };
    } catch (e) {
      app.log.error(e); reply.code(500); return { status: "error", reason: "delete failed" };
    }
  });

  const workerMaximaView = async () => ({
    maxima: await readOnboardingWorkerMaxima(getDriver()),
    min: MIN_WORKERS_PER_CLASS, max: MAX_WORKERS_PER_CLASS, defaults: DEFAULT_WORKER_MAX,
  });
  app.get("/onboarding/pool/settings", async () => ({ status: "ok", data: await workerMaximaView() }));
  app.patch("/onboarding/pool/settings", async (req, reply) => {
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = await setOnboardingWorkerMaxima(getDriver(), body, new Date().toISOString());
    if (r.kind === "invalid") { reply.code(400); return { status: "error", reason: r.reason }; }
    return { status: "ok", data: { ...(await workerMaximaView()), appliesOn: "next pool pass" } };
  });

  app.get("/onboarding/pool", async (_req, reply) => {
    try {
      return { status: "ok", data: await getPoolView(getDriver(), new Date().toISOString(), { fenceActive: maintenanceFenceActive() }) };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "onboarding pool unreadable" };
    }
  });

  app.post("/onboarding/run", async (req, reply) => {
    const provider = (req.body as { provider?: unknown } | null)?.provider;
    if (typeof provider !== "string" || !provider.trim()) {
      reply.code(400);
      return { status: "error", reason: "provider must be a non-empty string" };
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    const r = await requestOnboardingStep(getDriver(), runtimeDatabaseTarget(), provider);
    if (r.kind === "refused") {
      reply.code(r.reason === "invalid_provider" ? 400 : 409);
      return { status: "error", reason: r.reason };
    }
    reply.code(r.kind === "accepted" ? 202 : 200);
    return { status: "ok", data: { accepted: r.kind === "accepted", busy: r.kind === "busy", provider: r.provider } };
  });

  // Historical onboarding observability (Task #726): the read-model module validates and computes; the route only transports.
  const historical = (name: string, read: (q: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
    app.get(`/onboarding/observability/${name}`, async (req, reply) => {
      try {
        return { status: "ok", data: await read(req.query as Record<string, unknown>) };
      } catch (e) {
        if (e instanceof ObservabilityQueryError) { reply.code(e.status); return { status: "error", reason: e.message }; }
        // A database that has not applied the metric migrations (v47+ / v55) cannot answer: say so, typed, instead of a generic 500.
        if (e instanceof Error && ((e as Error & { code?: string }).code === "42P01" || /no such table: onboarding_(metric|alert)_/.test(e.message))) {
          reply.code(503);
          return { status: "error", reason: "onboarding metric history is unavailable: the database schema is behind (migrations v47..v55 not applied)" };
        }
        app.log.error(e);
        reply.code(500);
        return { status: "error", reason: `onboarding ${name} history unreadable` };
      }
    });
  historical("summary", (q) => readSummary(getDriver(), parseRange(q as RangeQuery)));
  historical("series", (q) => readSeries(getDriver(), parseRange(q as RangeQuery), parseMetric(q.metric, q.group, q.lane)));
  historical("lanes", (q) => readLanes(getDriver(), parseRange(q as RangeQuery), q));
  historical("alerts", (q) => readAlerts(getDriver(), parseRange(q as RangeQuery), q));
}
