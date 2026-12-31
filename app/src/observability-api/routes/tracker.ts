// routes/tracker.ts — changes to one tracked application. `:number` is the tracker number of GET /applications.
import type { FastifyInstance } from "fastify";
import { deleteApplication } from "../../applications/delete.ts";
import { changeApplicationStatus } from "../../applications/status.ts";
import { ActionError } from "../../lib/action-error.ts";
import { answer } from "./answer.ts";
import { objectBody, wholeNumber } from "./input.ts";

export async function trackerRoutes(app: FastifyInstance) {
  app.patch<{ Params: { number: string } }>("/applications/:number/status", (req, reply) =>
    answer(reply, () => {
      const number = wholeNumber(req.params.number, "application number");
      const { status } = objectBody(req.body);
      if (typeof status !== "string" || !status.trim() || status.startsWith("-") || /[|\r\n*]/.test(status)) {
        throw new ActionError(400, "status is required and must be a canonical status");
      }
      return changeApplicationStatus(number, status.trim(), "web");
    }),
  );

  app.delete<{ Params: { number: string } }>("/applications/:number", (req, reply) =>
    answer(reply, () => deleteApplication(wholeNumber(req.params.number, "application number"), objectBody(req.body).dryRun === true)),
  );
}
