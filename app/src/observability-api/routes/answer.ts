// answer.ts — the ok / error envelope of the routes that act on the person's files: an ActionError answers with its own
// status and safe reason; anything else is logged and answered without details.
import type { FastifyReply } from "fastify";
import { ActionError } from "../../lib/action-error.ts";

export async function answer(reply: FastifyReply, run: () => unknown) {
  try {
    return { status: "ok", data: await run() };
  } catch (err) {
    if (err instanceof ActionError) {
      reply.code(err.httpStatus);
      if (err.retryAfter) reply.header("Retry-After", String(err.retryAfter));
      return { status: "error", reason: err.message };
    }
    reply.log.error(err);
    reply.code(500);
    return { status: "error", reason: "the action failed; see the API log" };
  }
}
