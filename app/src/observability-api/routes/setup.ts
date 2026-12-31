// routes/setup.ts — the person's settings files (profile, search filters) and the setup check.
import type { FastifyInstance } from "fastify";
import { readDoctorReport } from "../../cli/doctor-report.ts";
import { updateSearchFilters } from "../../portals/search-filters.ts";
import { updateProfile } from "../../profile/store.ts";
import { answer } from "./answer.ts";
import { objectBody, optionalText, textList, wholeNumber } from "./input.ts";

export async function setupRoutes(app: FastifyInstance) {
  app.patch("/profile", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      const text = (key: string) => optionalText(body[key], key);
      const amount = (key: string) => (body[key] == null ? undefined : wholeNumber(body[key], key));
      return updateProfile({
        name: text("name"),
        email: text("email"),
        location: text("location"),
        roles: textList(body.roles, "roles"),
        compMin: amount("compMin"),
        compMax: amount("compMax"),
        currency: text("currency"),
        remote: text("remote"),
      });
    }),
  );

  app.patch("/portals/search-filters", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      return updateSearchFilters({ roles: textList(body.roles, "roles"), location: textList(body.location, "location") });
    }),
  );

  app.get("/doctor", (_req, reply) => answer(reply, () => readDoctorReport()));
}
