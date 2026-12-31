// src/runtime-control/index.ts — public surface of the shared runtime-control library (Taiga SCOPE Story #749, ADR-0075).
//
// Desired-state contract (Task #752 RC-5, completed by Task #802) — exactly ONE owner and ONE writer:
//   runtime_modules.desired / desired_changed_at is the only scheduler desired state. It is written through the asynchronous
//   setDesired / stopAll / startAll path. scheduler_jobs holds schedule/cadence only: there is no mirror column, trigger, or fallback.
//   Admission that must not race a claim goes through admitAndClaim in the same transaction.
export * from "./types.ts";
export * from "./store.ts";
export * from "./client.ts";
export * from "./claim.ts";
export * from "./occurrence-scheduler.ts";
export * from "./unit-worker.ts";
export * from "./controller.ts";
export * from "./monitor.ts";
