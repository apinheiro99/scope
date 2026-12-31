// tests/support/scheduler-occurrence.ts — builds the canonical per-occurrence evidence a /schedulers entry carries
// (`occurrence.latest`), the only source of the last run's time, outcome and error text (Task #840).
export function ranAt(iso: string, { failed = false, errorMessage = null }: { failed?: boolean; errorMessage?: string | null } = {}) {
  return {
    evaluatedAt: iso,
    evidenceState: "ok" as const,
    latest: {
      scheduledFor: iso, expectedBy: null, status: failed ? "failed" : "completed", startedAt: iso, finishedAt: iso,
      durationMs: 500, runId: "occ-test", exitCode: failed ? 1 : 0, errorMessage, failureClass: null, logRef: null, updatedAt: iso,
    },
  };
}
