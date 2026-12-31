// routes/gmail-oauth.ts - the ONE Gmail OAuth renewal flow (Taiga Story #43, ADR-0042).
//
// POST /integrations/gmail/oauth/start    -> { authorizationUrl, expiresInSeconds }
// POST /integrations/gmail/oauth/complete  { address } -> { ok, stored, verified, reason?, failureClass?, detail? }
//
// Both are called by the dashboard through its same-origin proxy, so the origin guard
// applies. `address` is the full address the user copied from the browser after Google
// redirected to localhost; it is parsed here, never in the browser, and is not logged.
import type { FastifyInstance } from "fastify";
import { OAuthFlowError } from "../../gmail-oauth.ts";
import { GmailOAuthWebFlow } from "../../gmail-oauth-web.ts";

const MAX_ADDRESS_LENGTH = 4096;

export interface GmailOAuthRoutesOptions {
  flow?: GmailOAuthWebFlow;
}

export async function gmailOAuthRoutes(app: FastifyInstance, opts: GmailOAuthRoutesOptions) {
  const flow = opts.flow ?? new GmailOAuthWebFlow();

  app.post("/integrations/gmail/oauth/start", async (_req, reply) => {
    try {
      return { status: "ok", data: await flow.start() };
    } catch (err) {
      if (err instanceof OAuthFlowError) {
        reply.code(409);
        return { status: "error", reason: err.reason, detail: err.message };
      }
      reply.code(500);
      return { status: "error", reason: "internal", detail: `could not start the authorization: ${err instanceof Error ? err.message : String(err)}` };
    }
  });

  app.post<{ Body: { address?: unknown } }>("/integrations/gmail/oauth/complete", async (req, reply) => {
    const address = (req.body ?? {}).address;
    if (typeof address !== "string" || address.length > MAX_ADDRESS_LENGTH) {
      reply.code(400);
      return { status: "error", reason: "address must be a string of at most 4096 characters" };
    }
    return { status: "ok", data: await flow.completeFromAddress(address) };
  });
}
