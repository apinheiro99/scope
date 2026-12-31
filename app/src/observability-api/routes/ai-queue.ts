// routes/ai-queue.ts — the AI work queue: the panel adds and watches items; the runner in the web server or ChatGPT (through MCP) claims them.
import type { FastifyInstance } from "fastify";
import { AiQueue, type AiStep, type NewAiItem } from "../../ai-queue/queue.ts";
import { ActionError } from "../../lib/action-error.ts";
import { getDriver } from "../db.ts";
import { answer } from "./answer.ts";
import { objectBody, optionalText, textList, wholeNumber } from "./input.ts";

type ById = { Params: { id: string } };

const queue = () => new AiQueue(getDriver());
const itemId = (value: string) => wholeNumber(value, "queue item id");

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ActionError(400, `${name} is required`);
  return value;
}

function newItem(body: Record<string, unknown>): NewAiItem {
  return {
    ref: requiredText(body.ref, "ref"),
    kind: requiredText(body.kind, "kind"),
    title: requiredText(body.title, "title"),
    subtitle: optionalText(body.subtitle, "subtitle"),
    page: optionalText(body.page, "page"),
    input: optionalText(body.input, "input") ?? "",
    batchId: optionalText(body.batchId, "batchId"),
    prompt: requiredText(body.prompt, "prompt"),
    remotePrompt: optionalText(body.remotePrompt, "remotePrompt") ?? null,
  };
}

export async function aiQueueRoutes(app: FastifyInstance) {
  app.get("/ai-queue", (_req, reply) => answer(reply, () => queue().list()));

  app.get<ById>("/ai-queue/:id", (req, reply) => answer(reply, () => queue().get(itemId(req.params.id))));

  app.put("/ai-queue/agent", (req, reply) =>
    answer(reply, () => queue().setAgent(requiredText(objectBody(req.body).agent, "agent"))));

  app.post("/ai-queue", (req, reply) => answer(reply, () => queue().enqueue(newItem(objectBody(req.body)))));

  app.post("/ai-queue/claim", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      const kinds = textList(body.kinds, "kinds");
      return queue().claim(requiredText(body.agent, "agent"), { ref: optionalText(body.ref, "ref"), kinds: kinds.length ? kinds : undefined });
    }));

  app.post<ById>("/ai-queue/:id/progress", (req, reply) =>
    answer(reply, () => {
      const { steps, partial } = objectBody(req.body);
      if (!Array.isArray(steps)) throw new ActionError(400, "steps must be a list");
      return queue().progress(itemId(req.params.id), steps as AiStep[], optionalText(partial, "partial"));
    }));

  app.post<ById>("/ai-queue/:id/answer", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      return queue()
        .answer(itemId(req.params.id), requiredText(body.answer, "answer"), {
          tokens: typeof body.tokens === "number" ? body.tokens : undefined,
          costUsd: typeof body.costUsd === "number" ? body.costUsd : undefined,
        })
        .then(({ id, status }) => ({ id, status }));
    }));

  app.post<ById>("/ai-queue/:id/finish", (req, reply) =>
    answer(reply, () => {
      const body = objectBody(req.body);
      return queue().finish(itemId(req.params.id), { error: optionalText(body.error, "error"), answer: optionalText(body.answer, "answer") });
    }));

  app.post("/ai-queue/interrupted", (_req, reply) => answer(reply, () => queue().failInterrupted()));

  app.delete<ById>("/ai-queue/:id", (req, reply) => answer(reply, () => queue().remove(itemId(req.params.id))));

  app.delete("/ai-queue", (_req, reply) => answer(reply, () => queue().clearFinished()));
}
