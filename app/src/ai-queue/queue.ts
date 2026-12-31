// The AI work queue: strictly first in, first out, one item running at a time. The agent the person selected takes it:
// SCOPE runs it with a CLI on this machine, or ChatGPT claims it through MCP and returns the answer.
import type { DbDriver } from "../db/driver.ts";
import { ActionError } from "../lib/action-error.ts";

export const TUNNEL_AGENT = "chatgpt-tunnel";
export const AI_AGENTS = [TUNNEL_AGENT, "claude", "codex", "copilot"] as const;
/** Background jobs stay in line across a restart; the other kinds have a page waiting for them. */
export const JOB_KINDS = ["evaluate", "pdf", "research", "fix-portal", "career-site"] as const;
/** Kinds whose answer SCOPE still has to save (report, PDF) after it arrives. */
const APPLIED_KINDS: readonly string[] = ["evaluate", "pdf"];
const AGENT_KEY = "ai_agent";
const LIST_LIMIT = 100;
const LIST_ANSWER_CHARS = 8000;
const NEEDS_CLI = "This task needs Claude Code or Codex: it runs programs on this machine.";

export type AiStatus = "waiting" | "running" | "answered" | "done" | "failed";
export type AiStep = { kind: "tool" | "status"; label: string; ts: number };
export type NewAiItem = {
  ref: string;
  kind: string;
  title: string;
  subtitle?: string | null;
  page?: string | null;
  input: string;
  batchId?: string | null;
  prompt: string;
  remotePrompt: string | null;
};
export type AiItem = {
  id: number;
  ref: string;
  kind: string;
  title: string;
  subtitle: string | null;
  page: string | null;
  input: string;
  batchId: string | null;
  status: AiStatus;
  agent: string | null;
  answer: string | null;
  steps: AiStep[];
  error: string | null;
  tokens: number | null;
  costUsd: number | null;
  createdAt: string;
  finishedAt: string | null;
};
export type ClaimedAiItem = AiItem & { prompt: string };

type Row = Record<string, unknown>;

const iso = (value: unknown) => (value == null ? null : new Date(value as string).toISOString());

function toItem(row: Row): AiItem {
  return {
    id: Number(row.id),
    ref: String(row.ref),
    kind: String(row.kind),
    title: String(row.title),
    subtitle: (row.subtitle as string) ?? null,
    page: (row.page as string) ?? null,
    input: String(row.input),
    batchId: (row.batch_id as string) ?? null,
    status: row.status as AiStatus,
    agent: (row.agent as string) ?? null,
    answer: (row.answer as string) ?? null,
    steps: typeof row.steps === "string" ? JSON.parse(row.steps) : ((row.steps as AiStep[]) ?? []),
    error: (row.error as string) ?? null,
    tokens: row.tokens == null ? null : Number(row.tokens),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    createdAt: iso(row.created_at)!,
    finishedAt: iso(row.finished_at),
  };
}

export class AiQueue {
  private readonly db: DbDriver;

  constructor(db: DbDriver) {
    this.db = db;
  }

  async agent(db: DbDriver = this.db): Promise<string> {
    const [row] = await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [AGENT_KEY]);
    return row?.value ?? TUNNEL_AGENT;
  }

  async setAgent(agent: string): Promise<void> {
    if (!(AI_AGENTS as readonly string[]).includes(agent)) throw new ActionError(400, `agent must be one of: ${AI_AGENTS.join(", ")}`);
    await this.db.exec(
      "INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
      [AGENT_KEY, agent, new Date().toISOString()],
    );
  }

  async enqueue(item: NewAiItem): Promise<AiItem> {
    if (item.remotePrompt === null && (await this.agent()) === TUNNEL_AGENT) throw new ActionError(409, NEEDS_CLI);
    const [row] = await this.db.query<Row>(
      `INSERT INTO ai_queue (ref, kind, title, subtitle, page, input, batch_id, prompt, remote_prompt, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [item.ref, item.kind, item.title, item.subtitle ?? null, item.page ?? null, item.input, item.batchId ?? null, item.prompt, item.remotePrompt, new Date().toISOString()],
    );
    return toItem(row);
  }

  async list(): Promise<{ agent: string; waiting: number; items: AiItem[] }> {
    const [count] = await this.db.query<{ n: string }>("SELECT count(*) AS n FROM ai_queue WHERE status = 'waiting'");
    const rows = await this.db.query<Row>("SELECT * FROM ai_queue ORDER BY id DESC LIMIT ?", [LIST_LIMIT]);
    const items = rows.map(toItem).map((item) => ({ ...item, answer: item.answer?.slice(-LIST_ANSWER_CHARS) ?? null }));
    return { agent: await this.agent(), waiting: Number(count.n), items };
  }

  async get(id: number): Promise<AiItem> {
    const [row] = await this.db.query<Row>("SELECT * FROM ai_queue WHERE id = ?", [id]);
    if (!row) throw new ActionError(404, "no such item in the AI queue");
    return toItem(row);
  }

  /** Takes the oldest waiting item. `ref` and `kinds` only say whether the caller can run that one: nothing is skipped for them. */
  async claim(agent: string, only: { ref?: string; kinds?: readonly string[] } = {}): Promise<ClaimedAiItem | null> {
    const remote = agent === TUNNEL_AGENT;
    return this.db.transaction(async (tx) => {
      if ((await this.agent(tx)) !== agent) {
        if (remote) throw new ActionError(409, "the ChatGPT tunnel is not the selected AI tool in SCOPE");
        return null;
      }
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('ai_queue'))");
      const [running] = await tx.query<Row>("SELECT * FROM ai_queue WHERE status = 'running'");
      // ChatGPT asking again (a new conversation, a lost reply) gets the item it already holds.
      if (running) return remote && running.agent === agent ? { ...toItem(running), prompt: String(running.remote_prompt) } : null;
      for (;;) {
        const [next] = await tx.query<Row>("SELECT * FROM ai_queue WHERE status = 'waiting' ORDER BY id LIMIT 1");
        if (!next) return null;
        const prompt = (remote ? next.remote_prompt : next.prompt) as string | null;
        if (prompt === null) {
          await this.close(Number(next.id), NEEDS_CLI, tx);
          continue;
        }
        if ((only.ref && next.ref !== only.ref) || (only.kinds && !only.kinds.includes(String(next.kind)))) return null;
        const [claimed] = await tx.query<Row>("UPDATE ai_queue SET status = 'running', agent = ?, claimed_at = ? WHERE id = ? RETURNING *", [agent, new Date().toISOString(), Number(next.id)]);
        return { ...toItem(claimed), prompt };
      }
    });
  }

  /** `partial` is the answer so far. false = the item was removed or closed: stop working on it. */
  async progress(id: number, steps: AiStep[], partial?: string): Promise<boolean> {
    const rows = await this.db.query("UPDATE ai_queue SET steps = ?::jsonb, answer = COALESCE(?, answer) WHERE id = ? AND status IN ('running','answered') RETURNING id", [JSON.stringify(steps), partial ?? null, id]);
    return rows.length > 0;
  }

  async answer(id: number, answer: string, cost: { tokens?: number; costUsd?: number } = {}): Promise<AiItem> {
    if (!answer.trim()) throw new ActionError(400, "the answer is empty");
    const item = await this.get(id);
    if (item.status !== "running") throw new ActionError(409, `this item is ${item.status}, not in progress`);
    const applied = APPLIED_KINDS.includes(item.kind);
    const [row] = await this.db.query<Row>(
      "UPDATE ai_queue SET status = ?, answer = ?, tokens = ?, cost_usd = ?, finished_at = ? WHERE id = ? AND status = 'running' RETURNING *",
      [applied ? "answered" : "done", answer, cost.tokens ?? null, cost.costUsd ?? null, applied ? null : new Date().toISOString(), id],
    );
    if (!row) throw new ActionError(409, "this item is no longer in progress");
    return toItem(row);
  }

  /** `answer` replaces the stored one, once SCOPE has saved what was inside it. */
  async finish(id: number, result: { error?: string; answer?: string } = {}): Promise<void> {
    await this.db.exec("UPDATE ai_queue SET answer = COALESCE(?, answer) WHERE id = ?", [result.answer ?? null, id]);
    await this.close(id, result.error ?? null, this.db);
  }

  async remove(id: number): Promise<void> {
    await this.db.exec("DELETE FROM ai_queue WHERE id = ?", [id]);
  }

  async clearFinished(): Promise<void> {
    await this.db.exec("DELETE FROM ai_queue WHERE status IN ('done','failed')");
  }

  /** At web server start: a CLI run cut in half is not repeated on its own (it costs tokens), and nobody waits for a page's item any more. */
  async failInterrupted(): Promise<void> {
    await this.db.exec(
      `UPDATE ai_queue SET status = 'failed', error = 'Interrupted: SCOPE restarted', finished_at = ?
       WHERE (status = 'running' AND agent <> ?) OR (status = 'waiting' AND kind NOT IN (${JOB_KINDS.map(() => "?").join(",")}))`,
      [new Date().toISOString(), TUNNEL_AGENT, ...JOB_KINDS],
    );
  }

  private async close(id: number, error: string | null, db: DbDriver): Promise<void> {
    await db.exec("UPDATE ai_queue SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status IN ('waiting','running','answered')", [
      error === null ? "done" : "failed",
      error,
      new Date().toISOString(),
      id,
    ]);
  }
}
