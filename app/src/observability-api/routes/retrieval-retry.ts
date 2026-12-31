// routes/retrieval-retry.ts — Config surface of the retrieval retry policy (Taiga SCOPE Story #495 / Task #499, ADR-0062).
// The policy is `runtime_settings` rows (retrieval_retry_*); this route reads them through src/retrieval-retry-config.ts and
// validates a patch with the same parser the worker uses, so a value the worker would reject is never stored. The worker is
// driven only by the onboarding orchestrator/pool (Task #837); there is no standalone retrieval scheduler to enable.
import { readRuntimeSettingRowsAsync, upsertRuntimeSettingRowsAsync } from "../../../lib/runtime-settings-store.ts";
import { sendToOnboarding } from "../../retrieval-send-to-onboarding.ts";
import type { FastifyInstance } from "fastify";
import { RETRY_CONFIG_KEYS, RETRY_CONFIG_SEED, RetryConfigError, parseRetryPolicy, validateRetryPatch } from "../../retrieval-retry-config.ts";
import { readFence } from "../../maintenance/state.ts";
import { getDriver } from "../db.ts";
import { getPostingRevalidationAsync, getRetrievalQueueSummaryAsync, isRetrievalView, listExpiredRechecksAsync, listRetrievalQueueAsync, RETRIEVAL_VIEWS } from "../../lib/read/retrieval-queue.ts";
import { queuedPostingIdsAsync, retryNow } from "../../retrieval-retry-store.ts";
import { listPostingRechecks, RECHECK_STATUSES, requestPostingRecheck } from "../../retrieval-recheck.ts";
import type { CaseStatus } from "../../retrieval-recheck.ts";
import { runAutoDelete } from "../../expired-auto-delete.ts";
import { deletePostingGuarded } from "../../retrieval-outcome-policy.ts";

async function rawValues(): Promise<Record<string, string>> {
  const read = () => readRuntimeSettingRowsAsync(getDriver(), RETRY_CONFIG_KEYS);
  let rows = await read();
  // A missing row is repaired from the canonical seed, never from an in-memory fallback.
  if (rows.length < RETRY_CONFIG_SEED.length) {
    const now = new Date().toISOString();
    const existing = new Set(rows.map((r) => r.key));
    const missing = Object.fromEntries(RETRY_CONFIG_SEED.filter(([key]) => !existing.has(key)));
    await upsertRuntimeSettingRowsAsync(getDriver(), missing, now);
    rows = await read();
  }
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

async function snapshot() {
  return { settings: parseRetryPolicy(await rawValues()) };
}

const MAX_BATCH = 200;

/** Distinct positive integers, or an error sentence. */
function postingIdsOf(body: unknown): number[] | string {
  const ids = (body as { postingIds?: unknown } | null)?.postingIds;
  if (!Array.isArray(ids) || ids.length === 0) return "postingIds must be a non-empty array";
  if (ids.length > MAX_BATCH) return `at most ${MAX_BATCH} postings per request`;
  if (!ids.every((n) => Number.isInteger(n) && (n as number) > 0)) return "postingIds must be positive integers";
  return [...new Set(ids as number[])];
}

/** The /retrieval-retry/summary read model, shared by the route and the Pipeline screen snapshot. Throws when unreadable. */
export async function readRetrievalSummary() {
  const summary = await getRetrievalQueueSummaryAsync(getDriver());
  const policy = (await snapshot()).settings;
  return { ...summary, mismatchAction: policy.mismatchAction };
}

/** The /retrieval-retry/items read model for one view (limit/offset default inside the reader). */
export function readRetrievalItems(view: Parameters<typeof listRetrievalQueueAsync>[1]) {
  return listRetrievalQueueAsync(getDriver(), view, {});
}

export async function retrievalRetryRoutes(app: FastifyInstance) {
  // ---- Pipeline operational views (Task #500): rows and counters from the same SQL; the UI holds no rules ----
  app.get("/retrieval-retry/summary", async (_req, reply) => {
    try {
      return { status: "ok", data: await readRetrievalSummary() };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "retrieval queue unreadable" };
    }
  });

  // Manual per-posting recheck request (Task #786 / Issue #821): the governed action moved here from POST /onboarding/reevaluate. Opens (or reuses) ONE case for a
  // posting; the fetch is queued in the governed lane. 201 created, 200 existing, 400 bad id, 404 unknown posting, 409 refused (terminal needs confirmation / no url),
  // 423 while a backup/restore holds the database. Dedup, terminal confirmation and the durable table are the Retrieval owner's (retrieval-recheck.ts).
  app.post("/retrieval-retry/rechecks", async (req, reply) => {
    const b = (req.body ?? {}) as { postingId?: unknown; condition?: unknown; confirmTerminal?: unknown; requestedBy?: unknown };
    if (!Number.isInteger(b.postingId) || (b.postingId as number) <= 0) {
      reply.code(400);
      return { status: "error", reason: "postingId must be a positive integer" };
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    const r = await requestPostingRecheck(getDriver(), {
      postingId: b.postingId as number,
      condition: typeof b.condition === "string" && b.condition.trim() ? b.condition.trim() : "manual",
      requestedBy: typeof b.requestedBy === "string" && b.requestedBy.trim() ? b.requestedBy.trim() : "api",
      confirmTerminal: b.confirmTerminal === true,
      now: new Date().toISOString(),
    });
    if (r.kind === "refused") {
      reply.code(r.reason === "posting_not_found" ? 404 : 409);
      return { status: "error", reason: r.reason };
    }
    reply.code(r.kind === "created" ? 201 : 200);
    return { status: "ok", data: { created: r.kind === "created", case: r.case } };
  });

  // Posting rechecks (Task #786 / Issue #821): the Retrieval-domain read of the manual per-posting recheck cases (status, outcome, before/after snapshots).
  // Replaces GET /onboarding/reevaluations. Pure read: cases settle when the governed retrieval completes an attempt, never here. ?postingId&status optional.
  app.get("/retrieval-retry/rechecks", async (req, reply) => {
    const q = req.query as { postingId?: string; status?: string };
    if (q.status !== undefined && !(RECHECK_STATUSES as readonly string[]).includes(q.status)) {
      reply.code(400);
      return { status: "error", reason: "status must be queued, running or done" };
    }
    let postingId: number | undefined;
    if (q.postingId !== undefined) {
      postingId = Number(q.postingId);
      if (!Number.isInteger(postingId) || postingId <= 0) { reply.code(400); return { status: "error", reason: "postingId must be a positive integer" }; }
    }
    return { status: "ok", data: { cases: await listPostingRechecks(getDriver(), { postingId, status: q.status as CaseStatus | undefined }) } };
  });

  app.get("/retrieval-retry/items", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (!q.view || !isRetrievalView(q.view)) {
      reply.code(400);
      return { status: "error", reason: `view must be one of ${RETRIEVAL_VIEWS.join(", ")}` };
    }
    const view = q.view;
    const limit = q.limit === undefined ? undefined : Number(q.limit);
    const offset = q.offset === undefined ? undefined : Number(q.offset);
    if ((limit !== undefined && (!Number.isInteger(limit) || limit < 1)) || (offset !== undefined && (!Number.isInteger(offset) || offset < 0))) {
      reply.code(400);
      return { status: "error", reason: "limit must be a positive integer and offset a non-negative integer" };
    }
    return { status: "ok", data: await listRetrievalQueueAsync(getDriver(), view, { limit, offset }) };
  });

  // Recheck history of one Expired posting (Task #664): what each background recheck saw and how certainty moved.
  app.get("/retrieval-retry/expired-rechecks", async (req, reply) => {
    const id = Number((req.query as Record<string, string | undefined>).postingId);
    if (!Number.isInteger(id) || id < 1) {
      reply.code(400);
      return { status: "error", reason: "postingId must be a positive integer" };
    }
    return { status: "ok", data: { postingId: id, rechecks: await listExpiredRechecksAsync(getDriver(), id) } };
  });

  // Governed auto-delete report (always a dry run here): who is at certainty >= 95, who is still in grace, who would be deleted.
  app.get("/retrieval-retry/auto-delete", async (_req, reply) => {
    try {
      return { status: "ok", data: await runAutoDelete(getDriver(), { forceDryRun: true }) };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "auto-delete report unreadable" };
    }
  });

  // Periodic revalidation of one verified posting (Task #665): its schedule (next_liveness_check) and what each check saw.
  app.get("/retrieval-retry/revalidations", async (req, reply) => {
    const id = Number((req.query as Record<string, string | undefined>).postingId);
    if (!Number.isInteger(id) || id < 1) {
      reply.code(400);
      return { status: "error", reason: "postingId must be a positive integer" };
    }
    return { status: "ok", data: { postingId: id, ...await getPostingRevalidationAsync(getDriver(), id) } };
  });

  // "Retry now" only schedules an immediate attempt in the queue; the worker still applies posting-owned retry timing and retry-side provider capacity.
  app.post("/retrieval-retry/retry-now", async (req, reply) => {
    const ids = postingIdsOf(req.body);
    if (typeof ids === "string") {
      reply.code(400);
      return { status: "error", reason: ids };
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    const requeued = await retryNow(getDriver(), ids, new Date().toISOString());
    return { status: "ok", data: { requeued, skipped: ids.filter((id) => !requeued.includes(id)) } };
  });

  // "Send to onboarding": the PO reviewed an Expired row and found it alive; it goes back to pending, held for onboarding.
  app.post("/retrieval-retry/send-to-onboarding", async (req, reply) => {
    const ids = postingIdsOf(req.body);
    if (typeof ids === "string") {
      reply.code(400);
      return { status: "error", reason: ids };
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    return { status: "ok", data: await sendToOnboarding(getDriver(), ids) };
  });

  // Deleting is explicit: the body must name how many postings it deletes, and each one is guarded (protected history refused).
  app.post("/retrieval-retry/delete", async (req, reply) => {
    const ids = postingIdsOf(req.body);
    if (typeof ids === "string") {
      reply.code(400);
      return { status: "error", reason: ids };
    }
    const confirmCount = (req.body as { confirmCount?: unknown }).confirmCount;
    if (confirmCount !== ids.length) {
      reply.code(400);
      return { status: "error", reason: `confirmCount must equal the number of postings to delete (${ids.length})` };
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    const deleted: number[] = [];
    const refused: { postingId: number; reason: string }[] = [];
    const queued = new Set(await queuedPostingIdsAsync(getDriver(), ids));
    for (const id of ids) {
      // This route serves the retrieval views: it never deletes a posting that is not in the retrieval queue.
      if (!queued.has(id)) {
        refused.push({ postingId: id, reason: "not_in_retrieval_queue" });
        continue;
      }
      const out = await deletePostingGuarded(getDriver(), id);
      if (out.deleted) deleted.push(id);
      else refused.push({ postingId: id, reason: out.refused ?? "refused" });
    }
    return { status: "ok", data: { deleted, refused } };
  });

  app.get("/retrieval-retry/settings", async (_req, reply) => {
    try {
      return { status: "ok", data: await snapshot() };
    } catch (e) {
      if (!(e instanceof RetryConfigError)) throw e;
      reply.code(500);
      return { status: "error", reason: `stored retry policy is invalid: ${e.message}` };
    }
  });

  app.patch<{ Body: Record<string, unknown> }>("/retrieval-retry/settings", async (req, reply) => {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).length === 0) {
      reply.code(400);
      return { status: "error", reason: "send at least one retrieval retry setting" };
    }
    let raw: Record<string, string>;
    try {
      raw = validateRetryPatch(await rawValues(), body);
    } catch (e) {
      if (!(e instanceof RetryConfigError)) throw e;
      reply.code(400);
      return { status: "error", reason: e.message };
    }
    if (readFence().active) {
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    const ts = new Date().toISOString();
    await upsertRuntimeSettingRowsAsync(getDriver(), raw, ts);
    return { status: "ok", data: await snapshot() };
  });
}
