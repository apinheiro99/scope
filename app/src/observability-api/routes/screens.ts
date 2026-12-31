// routes/screens.ts — Story #880 / Task #881: GET /screens/:screen, one coherent snapshot per operational screen.
// Answers { status: "ok", data: SnapshotEnvelope } or { status: "error" }; a failed build is explicit, never a partial success.
import type { FastifyInstance } from "fastify";
import { runScreenSnapshot, SnapshotBuildError } from "../screen-snapshot.ts";
import { buildScreen, isScreenName, SCREENS, ScreenParamError } from "../screens/index.ts";

/** The screen's own request-driven view state (filters, sort, loaded size), JSON in `?p=`. */
function parseParams(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined) return {};
  if (typeof raw !== "string" || raw.length > 4000) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function screenSnapshotRoutes(app: FastifyInstance) {
  app.get<{ Params: { screen: string }; Querystring: { p?: string } }>("/screens/:screen", async (req, reply) => {
    const { screen } = req.params;
    if (!isScreenName(screen)) {
      reply.code(404);
      return { status: "error", reason: `unknown screen; one of ${SCREENS.join(", ")}` };
    }
    const params = parseParams(req.query.p);
    if (params === null) {
      reply.code(400);
      return { status: "error", reason: "p must be a JSON object" };
    }
    try {
      return { status: "ok", data: await runScreenSnapshot(screen, () => buildScreen(screen, params, Date.now())) };
    } catch (e) {
      const cause = e instanceof SnapshotBuildError ? e : null;
      const invalid = cause && /view must be|days must be|invalid cursor|invalid sort/.test(cause.message);
      reply.code(invalid ? 400 : 500);
      return { status: "error", reason: invalid ? cause!.message : `${screen} snapshot could not be built` };
    }
  });
}
