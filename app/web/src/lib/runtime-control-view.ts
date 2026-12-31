// What the Stop / Start control of Observability says (ADR-0075). It only words the canonical read model of GET /runtime-control: nothing
// here derives module state, and holder text is built from the generic `{pid, command}` data the modules report.

export type Operational = "running" | "draining" | "idle" | "stopped" | "starting" | "error";
export interface RcResource { kind: string; id: string; heldSince: string; releasable?: boolean }
export interface RcErrorReason { code: string; module?: string; resource?: string; holder?: { pid: number; command: string }; detail?: string }
export interface RcAttention { code: "heartbeat_stale" | "module_error" | "hung" | "never_reported"; detail: string }
export interface RcModule {
  moduleKey: string;
  shape: "pool" | "scheduler" | "unit";
  hostModuleKey: string | null;
  desired: "on" | "off";
  desiredSource: string;
  admission: "open" | "locked";
  admissionReasons: string[];
  reportedOperational: Operational | null;
  operational: Operational | null;
  inFlight: number;
  inFlightItems: { kind: string; id: string }[];
  resources: RcResource[];
  stateDurationMs: number | null;
  error: RcErrorReason | null;
  changedSinceSnapshot: boolean;
  snapshotOutcome: "restored" | "kept_operator_override" | "kept_off" | null;
  fenceSuppressed: boolean;
  attention: RcAttention[];
}
export type ScopeState = "running" | "stopping" | "stop_attention" | "stopped" | "stop_failed";
export interface RcModel {
  generatedAt: string;
  scope: { state: ScopeState; since: string | null; startPartial: boolean };
  summary: { modules: number; byOperational: Record<string, number>; byAdmission: Record<string, number>; inFlight: number; needsAttention: number };
  modules: RcModule[];
  stop: { id: number; phase: "stopping" | "stopped" | "failed"; createdAt: string; updatedAt: string; durationMs: number; snapshot: { modules: string[]; count: number }; error: RcErrorReason | null } | null;
  start: { operationId: number | null; partial: boolean; unregistered: string[]; stoppedAt: string | null; startedAt: string | null; modules: { moduleKey: string; outcome: string; desired: string; operational: string | null; state: "settled" | "pending" | "error" }[] };
  maintenance: {
    fence: { active: boolean; stale: boolean; kind: string | null; origin: string | null; startedAt: string | null; ownerPid: number | null };
    quiesce: { id: number; kind: string; ownerLabel: string; ownerPid: number | null; createdAt: string; leaseExpiresAt: string }[];
  };
  externalHolders: { probed: boolean; holders: { pid: number; command: string; resources: string[] }[] };
  controlPlane: { kind: "control_plane"; stoppable: false; components: { name: string; available: boolean; stoppable: false; holdsDatabase: boolean }[] } | null;
}

/** The four approved scenarios plus the normal running state. `start_restore` is a Start whose restored modules have not all settled yet. */
export type Scenario = "running" | "stop_in_progress" | "fully_stopped" | "error" | "start_restore";

export function scenarioOf(m: RcModel): Scenario {
  if (m.scope.state === "stop_failed") return "error";
  if (m.scope.state === "stopping" || m.scope.state === "stop_attention") return "stop_in_progress";
  if (m.scope.state === "stopped") return "fully_stopped";
  return m.scope.startPartial ? "start_restore" : "running";
}

export const SCENARIO_TITLE: Record<Scenario, string> = {
  running: "is running",
  stop_in_progress: "is stopping",
  fully_stopped: "is fully stopped",
  error: "did not stop cleanly",
  start_restore: "is starting",
};

const humanize = (s: string) => s.replace(/[_-]+/g, " ");
export const holderText = (h: { pid: number; command: string }): string => `pid ${h.pid}${h.command ? ` (${h.command})` : ""}`;

/** The exact reason of an error/timeout: module, held resource and holder, as reported by the controller / the module. */
export function errorText(e: RcErrorReason): string {
  const parts = [e.code === "drain_timeout" ? "Did not quiesce in time" : e.code === "drain_deadline" ? "Still draining past the observation deadline (not a failure; it stops by itself when the work releases)" : humanize(e.code)];
  if (e.module) parts.push(`module ${e.module}`);
  if (e.resource) parts.push(`still holding ${humanize(e.resource.replace(":", " "))}`);
  if (e.holder) parts.push(`held by ${holderText(e.holder)}`);
  if (e.detail) parts.push(e.detail);
  return parts.join(" · ");
}

/** What Start will do, from the snapshot the Stop took: the modules that will come back and the ones that stay as they are. */
export function startPreview(m: RcModel): { restore: string[]; operatorChanged: string[] } {
  const snap = m.stop?.snapshot.modules ?? [];
  const changed = new Set(m.modules.filter((x) => x.changedSinceSnapshot).map((x) => x.moduleKey));
  return { restore: snap.filter((k) => !changed.has(k)), operatorChanged: snap.filter((k) => changed.has(k)) };
}

export const canStop = (m: RcModel): boolean => m.scope.state !== "stopped";
export const canStart = (m: RcModel): boolean => m.stop !== null;
