// routes/browser.ts — the panel browser's actions for a connected AI. The browser process does them; this side turns a
// resume id into the file to attach. The person's own input and live picture are not here: the web app talks to the process.
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { BROWSER_ACTIONS, type BrowserActionName, type UploadFile } from "../../browser/catalog.ts";
import { browserServiceUrl } from "../../browser/settings.ts";
import { RESUME_HTTP_STATUS, ResumeError } from "../../resume-match/resume-store.ts";

const TIMEOUT_MS = 45_000;
const attach = z.strictObject(BROWSER_ACTIONS.attach_resume.input);

/** `resume` turns a stored resume, the active one without an id, into the file to attach. */
export interface BrowserRoutesOptions { resume: (id?: number) => Promise<UploadFile> }

export async function browserRoutes(app: FastifyInstance, opts: BrowserRoutesOptions) {
  async function forward(reply: FastifyReply, action: string, body: unknown) {
    try {
      const res = await fetch(`${browserServiceUrl()}/agent/${action}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      reply.code(res.status);
      return await res.json();
    } catch {
      reply.code(503);
      return { status: "error", reason: "the browser is not running" };
    }
  }

  const reads = Object.entries(BROWSER_ACTIONS).filter(([, action]) => "reads" in action).map(([name]) => name);
  for (const name of reads) app.get(`/browser/${name}`, (_req, reply) => forward(reply, name, {}));

  app.post<{ Params: { action: string }; Body: unknown }>("/browser/actions/:action", async (req, reply) => {
    const { action } = req.params;
    if (!Object.hasOwn(BROWSER_ACTIONS, action) || reads.includes(action)) {
      reply.code(404);
      return { status: "error", reason: "no such action" };
    }
    if ((action as BrowserActionName) !== "attach_resume") return forward(reply, action, req.body ?? {});
    const input = attach.safeParse(req.body);
    if (!input.success) {
      reply.code(400);
      return { status: "error", reason: "give the file field's ref and, optionally, a resume id" };
    }
    try {
      return forward(reply, action, { ref: input.data.ref, file: await opts.resume(input.data.resumeId) });
    } catch (error) {
      if (!(error instanceof ResumeError)) throw error;
      reply.code(RESUME_HTTP_STATUS[error.code]);
      return { status: "error", reason: error.message };
    }
  });
}
