// src/runtime-control/types.ts — canonical runtime-control vocabulary (Taiga SCOPE Story #749 / Task #751, ADR-0075).
// One vocabulary for every work module; nothing here knows a module's business logic.

export const DESIRED = ["on", "off"] as const;
export type Desired = (typeof DESIRED)[number];

/** Who wrote `desired`. Only `operator` and `migration` are writable through setDesired; the controller sources belong to Stop/Start. */
export const DESIRED_SOURCES = ["operator", "stop_controller", "start_controller", "migration"] as const;
export type DesiredSource = (typeof DESIRED_SOURCES)[number];

export const SHAPES = ["pool", "scheduler", "unit"] as const;
export type Shape = (typeof SHAPES)[number];

export const OPERATIONAL = ["running", "draining", "idle", "stopped", "starting", "error"] as const;
export type Operational = (typeof OPERATIONAL)[number];

export type Admission = "open" | "locked";
export type AdmissionReason = "desired_off" | "stop_operation" | "maintenance" | "host_locked";

export type SnapshotOutcome = "restored" | "kept_operator_override" | "kept_off";
export type StopPhase = "stopping" | "stopped" | "completed" | "failed";

/** `timeout` is an error reason, never an operational state (ADR-0075). */
export type ErrorCode = "heartbeat_stale" | "drain_deadline" | "drain_timeout" | "module_error" | (string & {});

export interface ErrorReason {
  code: ErrorCode;
  module?: string;
  resource?: string;
  holder?: { pid: number; command: string };
  detail?: string;
}

export interface WorkItem { kind: string; id: string }
export interface OwnedResource { kind: string; id: string; heldSince: string; /** default true: the module can release and reacquire it lazily */ releasable?: boolean }

export const DEFAULT_REPORT_INTERVAL_MS = 30_000;
/** A reported running/draining/starting/idle state with a heartbeat older than this many intervals reads as error heartbeat_stale. */
export const STALE_HEARTBEAT_INTERVALS = 3;

export type RuntimeControlErrorCode = "unknown_module" | "unknown_host" | "invalid_source" | "invalid_report" | "invalid_input" | "database_busy";

export class RuntimeControlError extends Error {
  readonly code: RuntimeControlErrorCode;
  constructor(code: RuntimeControlErrorCode, message: string) {
    super(message);
    this.name = "RuntimeControlError";
    this.code = code;
  }
}

export const isOperational = (v: unknown): v is Operational => (OPERATIONAL as readonly string[]).includes(v as string);

export interface DeriveInput {
  admission: Admission;
  inFlight: number;
  /** releasable resources still held (a locked module is not quiescent until these are released) */
  releasableResources?: number;
  previous: Operational | null;
}

/**
 * The module-side derivation of its own operational state from admission and what it holds (ADR-0075 section 2).
 * `stopped` is only produced when locked AND quiescent; a controller never declares it.
 */
export function deriveOperational(i: DeriveInput): Operational {
  const holding = i.inFlight > 0 || (i.releasableResources ?? 0) > 0;
  if (i.admission === "locked") return holding ? "draining" : "stopped";
  if (i.inFlight > 0) return "running";
  if (i.previous === null || i.previous === "stopped") return "starting";
  return "idle";
}
