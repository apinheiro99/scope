// routes/followups.ts — due follow-ups, the follow-up log, pinned next dates and the cadence settings.
import type { FastifyInstance } from "fastify";
import { readDueFollowups } from "../../followup/due.ts";
import { FOLLOWUP_CHANNELS, logFollowup, pinNextFollowup, removeFollowup, unpinNextFollowup } from "../../followup/log.ts";
import { ActionError } from "../../lib/action-error.ts";
import { CADENCE_KEYS, readCadenceSettings, updateCadenceSettings } from "../../profile/store.ts";
import { answer } from "./answer.ts";
import { objectBody, optionalText, wholeNumber } from "./input.ts";

type ByAppNum = { Params: { appNum: string } };

function channelOf(value: unknown) {
  if (value === undefined) return undefined;
  const channel = FOLLOWUP_CHANNELS.find((c) => c.toLowerCase() === String(value).trim().toLowerCase());
  if (!channel) throw new ActionError(400, `channel must be one of: ${FOLLOWUP_CHANNELS.join(", ")}`);
  return channel;
}

export async function followupsRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { full?: string } }>("/followups", (req, reply) => answer(reply, () => readDueFollowups(req.query.full === "1")));

  app.post("/followups", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      return logFollowup({
        appNum: wholeNumber(body.appNum, "appNum"),
        company: optionalText(body.company, "company") ?? "",
        role: optionalText(body.role, "role"),
        date: optionalText(body.date, "date")?.trim(),
        channel: channelOf(body.channel),
        contact: optionalText(body.contact, "contact"),
        notes: optionalText(body.notes, "notes"),
      });
    }),
  );

  app.delete<{ Params: { num: string } }>("/followups/:num", (req, reply) =>
    answer(reply, () => removeFollowup(wholeNumber(req.params.num, "follow-up number"))),
  );

  app.post<ByAppNum>("/followups/pins/:appNum", (req, reply) =>
    answer(reply, () => pinNextFollowup(wholeNumber(req.params.appNum, "appNum"), optionalText(objectBody(req.body).date, "date")?.trim() ?? "")),
  );

  app.delete<ByAppNum>("/followups/pins/:appNum", (req, reply) =>
    answer(reply, () => unpinNextFollowup(wholeNumber(req.params.appNum, "appNum"))),
  );

  app.get("/followups/cadence", (_req, reply) => answer(reply, () => readCadenceSettings()));

  app.patch("/followups/cadence", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      const changes = Object.fromEntries(CADENCE_KEYS.filter((k) => body[k] != null).map((k) => [k, wholeNumber(body[k], k)]));
      return updateCadenceSettings(changes);
    }),
  );
}
