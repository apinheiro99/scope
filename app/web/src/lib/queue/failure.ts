import { QueueError } from "./server";

/** The queue's refusal as the route's own answer (same shape as api-forward). */
export function forwardFailure(e: unknown): Response {
  const status = e instanceof QueueError ? e.status : 500;
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status });
}
