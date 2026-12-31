// GENERATED MIRROR of src/lib/operational/observability-result.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// The ok / no_data / error / unreachable envelope every read answers; the operational rules take it as input.
export type ObservabilityResult<T> =
  | { state: "ok"; data: T }
  | { state: "no_data"; reason: string }
  | { state: "error"; reason: string }
  | { state: "unreachable"; reason: string };
