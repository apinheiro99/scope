// routes/postings.ts — Taiga Story #188 (Issue #185): canonical postings read
// path for the web. SQL lives in lib/read/postings.ts; this handler validates
// the query and shapes the ok / no_data / error envelope (CONTRACT.md).
import { readInboxAsync } from "../../lib/read/inbox.ts";
import { postingsTableIsEmptyAsync } from "../../lib/read/postings.ts";
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { addAgentPosting } from "../../career-site/add-posting.ts";
import { answer } from "./answer.ts";
import { objectBody, optionalText, wholeNumber } from "./input.ts";
import {
  getPostingAsync,
  getPostingsSummaryAsync,
  listPostingsAsync,
  MAX_LIMIT,
  POSTING_SORTS,
  POSTING_STATES,
  type PostingSort,
  type PostingState,
} from "../../lib/read/postings.ts";

type Query = Record<string, string | undefined>;

function intParam(raw: string | undefined, name: string, min: number, max: number): number | undefined | string {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer between ${min} and ${max}`;
  return n;
}

export async function postingsRoutes(app: FastifyInstance) {
  app.post("/postings", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      return addAgentPosting(getDriver(), {
        company: optionalText(body.company, "company") ?? "",
        title: optionalText(body.title, "title") ?? "",
        location: optionalText(body.location, "location"),
        description: optionalText(body.description, "description"),
        url: optionalText(body.url, "url"),
        task: optionalText(body.task, "task"),
        link: body.link === undefined ? undefined : wholeNumber(body.link, "link"),
      });
    }));

  /** True only when the postings table itself has no row (an empty Inbox is a normal answer, not "no data"). */
  const storeIsEmpty = async (): Promise<boolean> => {
    try {
      return await postingsTableIsEmptyAsync(getDriver());
    } catch {
      return true;
    }
  };

  app.get("/postings", async (req, reply) => {
    const query = req.query as Query;

    let states: PostingState[] | undefined;
    if (query.state) {
      states = query.state.split(",").map((s) => s.trim()) as PostingState[];
      const bad = states.find((s) => !POSTING_STATES.includes(s));
      if (bad) {
        reply.code(400);
        return { status: "error", reason: `unknown state "${bad}" (allowed: ${POSTING_STATES.join(", ")})` };
      }
    }
    if (query.sort && !POSTING_SORTS.includes(query.sort as PostingSort)) {
      reply.code(400);
      return { status: "error", reason: `unknown sort "${query.sort}" (allowed: ${POSTING_SORTS.join(", ")})` };
    }
    const limit = intParam(query.limit, "limit", 1, MAX_LIMIT);
    const offset = intParam(query.offset, "offset", 0, Number.MAX_SAFE_INTEGER);
    for (const v of [limit, offset]) {
      if (typeof v === "string") {
        reply.code(400);
        return { status: "error", reason: v };
      }
    }

    let page: Awaited<ReturnType<typeof listPostingsAsync>>;
    try {
      page = await listPostingsAsync(getDriver(), {
        states,
        q: query.q,
        company: query.company,
        provider: query.provider,
        sort: query.sort as PostingSort | undefined,
        limit: limit as number | undefined,
        offset: offset as number | undefined,
      });
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "postings unreadable" };
    }
    // no_data only when the canonical store itself is empty; a filter that
    // matches nothing is a normal ok answer with total 0.
    // The Inbox lists verified postings only, so it can be empty while the store is not (everyone is being re-evaluated).
    if (page.total === 0 && !query.state && !query.q && !query.company && !query.provider && await storeIsEmpty()) {
      return { status: "no_data", reason: "postings table is empty" };
    }
    return { status: "ok", data: page };
  });

  app.get("/postings/summary", async () => {
    let summary: Awaited<ReturnType<typeof getPostingsSummaryAsync>>;
    try {
      summary = await getPostingsSummaryAsync(getDriver());
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "postings unreadable" };
    }
    if (summary.total === 0 && await storeIsEmpty()) return { status: "no_data", reason: "postings table is empty" };
    return { status: "ok", data: summary };
  });

  app.get("/postings/inbox", async () => {
    try {
      return { status: "ok", data: { items: await readInboxAsync(getDriver()) } };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "postings unreadable" };
    }
  });

  // Registered after /postings/summary: the static path wins over the :id parameter.
  app.get("/postings/:id", async (req, reply) => {
    const raw = (req.params as { id: string }).id;
    const id = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id < 1) {
      reply.code(400);
      return { status: "error", reason: "id must be a positive integer" };
    }
    try {
      const posting = await getPostingAsync(getDriver(), id);
      if (!posting) {
        reply.code(404);
        return { status: "no_data", reason: `posting #${id} not found` };
      }
      return { status: "ok", data: posting };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "posting unreadable" };
    }
  });
}
