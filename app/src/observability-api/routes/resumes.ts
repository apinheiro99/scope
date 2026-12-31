// routes/resumes.ts — the resumes ("personas") postings are matched with. Every change first brings in edits made directly
// to cv.md, then writes the active resume back to that file and starts the background matching.
import { roleKeywords } from "../../resume-match/role.ts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { readFence } from "../../maintenance/state.ts";
import { afterQuiet, BackgroundRanking } from "../../resume-match/background-run.ts";
import { publishActiveResume, resumeFilePath, syncResumeFile } from "../../resume-match/resume-file.ts";
import { RESUME_HTTP_STATUS, ResumeError, ResumeStore, type Resume } from "../../resume-match/resume-store.ts";
import { readResumesView } from "../../resume-match/resumes-view.ts";
import { getDriver } from "../db.ts";

export interface ResumesRoutesOptions { file?: string; requestRanking?: () => void; editQuietMs?: number }
interface ResumeBody { name?: unknown; content?: unknown; archived?: unknown }
interface ResumeRequest { Params: { id: string }; Body: ResumeBody | null }

export async function resumesRoutes(app: FastifyInstance, opts: ResumesRoutesOptions) {
  const file = opts.file ?? resumeFilePath();
  const requestRanking = opts.requestRanking ?? new BackgroundRanking().request;
  const requestRankingAfterEdit = afterQuiet(requestRanking, opts.editQuietMs);

  async function answer<T>(reply: FastifyReply, work: () => Promise<T>) {
    try {
      return { status: "ok", data: await work() };
    } catch (err) {
      if (!(err instanceof ResumeError)) throw err;
      reply.code(RESUME_HTTP_STATUS[err.code]);
      return { status: "error", reason: err.message };
    }
  }

  function change(reply: FastifyReply, apply: (store: ResumeStore) => Promise<Resume | null>, rank = requestRanking) {
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    return answer(reply, async () => {
      const store = new ResumeStore(getDriver());
      await syncResumeFile(store, file);
      const resume = await apply(store);
      await publishActiveResume(store, file);
      rank();
      return resume;
    });
  }

  app.get("/resumes", async (_req, reply) => answer(reply, () => readResumesView(getDriver())));

  app.get<{ Params: { id: string } }>("/resumes/:id", async (req, reply) => answer(reply, async () => {
    const resume = await new ResumeStore(getDriver()).get(resumeId(req.params.id));
    return { ...resume, roles: roleKeywords(resume.content) };
  }));

  app.post("/resumes/sync", async (_req, reply) => change(reply, (store) => store.active()));

  app.post<{ Body: ResumeBody | null }>("/resumes", async (req, reply) =>
    change(reply, (store) => store.create(text(req.body?.name, "name"), text(req.body?.content, "content"))));

  app.post<{ Params: { id: string } }>("/resumes/:id/activate", async (req, reply) => change(reply, (store) => store.activate(resumeId(req.params.id))));

  app.patch<ResumeRequest>("/resumes/:id", async (req, reply) => change(reply, async (store) => {
    const id = resumeId(req.params.id);
    const { name, content, archived } = req.body ?? {};
    if (archived !== undefined && typeof archived !== "boolean") throw new ResumeError("invalid", "archived must be true or false");
    if (name !== undefined) await store.rename(id, text(name, "name"));
    if (content !== undefined) await store.saveContent(id, text(content, "content"), { editing: true });
    if (archived !== undefined) await store.setArchived(id, archived);
    return store.get(id);
  }, req.body?.content === undefined ? requestRanking : requestRankingAfterEdit));
}

function resumeId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw new ResumeError("invalid", "id must be a positive integer");
  return id;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new ResumeError("invalid", `${field} is required`);
  return value;
}
