// src/execution-order.ts — the ONE canonical Execution order (Taiga SCOPE Task #705, Story #700, ADR-0072).
// Global FIFO by eligibility time, then posting id. Whether a retry was attempted before is NOT an ordering key: a
// recoverable/inconclusive posting becomes eligible later (its next_retry_at moves forward) and so naturally rotates behind
// the work that is eligible now. The retry store (SQL `listDue`), the pool lane dispatcher and the queue read model all use
// this definition, so the scheduler and the console can never disagree about "who is next".

/** SQL ORDER BY fragment over retrieval_retries rows (eligibility time, then posting id). */
export const EXECUTION_ORDER_SQL = "COALESCE(next_retry_at, first_attempt_at), posting_id";

export interface ExecutionOrderKey {
  /** ISO time the work became (or becomes) eligible. */
  queuedAt: string;
  postingId: number;
}

/** Comparator equal to {@link EXECUTION_ORDER_SQL}. */
export function compareExecutionOrder(a: ExecutionOrderKey, b: ExecutionOrderKey): number {
  if (a.queuedAt !== b.queuedAt) return a.queuedAt < b.queuedAt ? -1 : 1;
  return a.postingId - b.postingId;
}
