// routes/activity.ts — what happened lately: offers not yet evaluated and a component's log.
import type { FastifyInstance } from "fastify";
import { FRESH_DAYS, readWhatsNew } from "../../discovery/whats-new.ts";
import { listApplicationsAsync } from "../../lib/read/applications.ts";
import { readComponentLog, readRawLog } from "../../observability/component-log.ts";
import { getDriver } from "../db.ts";
import { answer } from "./answer.ts";

export async function activityRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { days?: string } }>("/whats-new", (req, reply) =>
    answer(reply, async () => {
      const days = Math.min(30, Math.max(1, Number(req.query.days) || FRESH_DAYS));
      const applications = await listApplicationsAsync(getDriver());
      return readWhatsNew(getDriver(), days, applications.map((a) => a.company));
    }),
  );

  app.get<{ Params: { component: string }; Querystring: { runId?: string } }>("/logs/:component", (req, reply) =>
    answer(reply, () => readComponentLog(req.params.component, req.query.runId)),
  );

  app.get<{ Params: { name: string } }>("/log-files/:name", (req, reply) => answer(reply, () => readRawLog(req.params.name)));
}
