// src/runtime-control/client.ts — the module-side client of the shared runtime-control mechanism (ADR-0075, RC-1/3/4/12).
// One client per module instance. It never owns a DB handle: `withDb` is supplied by the module (a long-lived driver for a pool loop,
// open-per-call for schedulers and unit workers), so the same library serves all three runtime shapes and the module decides when
// its handle exists. In-flight work and owned resources are tracked in memory and reported through the shared store.
import type { DbDriver } from "../db/driver.ts";
import { getModule, heartbeat as storeHeartbeat, reportState } from "./store.ts";
import { deriveOperational, type Admission, type AdmissionReason, type ErrorReason, type Operational, type OwnedResource, type WorkItem } from "./types.ts";

export interface AdmissionDecision { admission: Admission; reasons: AdmissionReason[] }
export type WithDb = <T>(fn: (db: DbDriver) => Promise<T>) => Promise<T>;

export interface RuntimeControlClientOptions {
  moduleKey: string;
  withDb: WithDb;
  /** the file-based maintenance fence (authoritative while the DB is replaced); while true the client performs no DB access (RC-4) */
  fenceActive?: () => boolean;
  now?: () => Date;
  pid?: number;
  instanceId?: string;
}

export interface WorkToken { readonly item: WorkItem }

export class RuntimeControlClient {
  private readonly work = new Set<WorkToken>();
  private readonly held = new Map<string, OwnedResource>();
  private previous: Operational | null = null;
  private lastAdmission: Admission = "open";
  private dirty = true;
  private lastSignature = "";
  private errorReason: ErrorReason | null = null;

  private readonly opts: RuntimeControlClientOptions;
  constructor(opts: RuntimeControlClientOptions) { this.opts = opts; }

  get inFlight(): number { return this.work.size; }
  /** The last admission this client read: a synchronous view for loops that cannot await (e.g. a pool's shouldStop). */
  get locked(): boolean { return this.lastAdmission === "locked"; }
  /** The operational state this client last published (null before the first report). */
  get lastOperational(): Operational | null { return this.previous; }
  private now(): Date { return this.opts.now ? this.opts.now() : new Date(); }
  private fenced(): boolean { return this.opts.fenceActive ? this.opts.fenceActive() : false; }

  /** RC-1: the single admission check before every claim/dequeue. A fenced module answers without opening the DB. */
  async admit(): Promise<AdmissionDecision> {
    let decision: AdmissionDecision;
    if (this.fenced()) {
      decision = { admission: "locked", reasons: ["maintenance"] };
    } else {
      const view = await this.opts.withDb((db) => getModule(db, this.opts.moduleKey, this.now()));
      decision = view ? { admission: view.admission, reasons: view.admissionReasons } : { admission: "locked", reasons: ["desired_off"] };
    }
    this.lastAdmission = decision.admission;
    return decision;
  }

  beginWork(item: WorkItem): WorkToken { const t = { item }; this.work.add(t); this.dirty = true; return t; }
  endWork(token: WorkToken): void { if (this.work.delete(token)) this.dirty = true; }
  trackResource(r: { kind: string; id: string; releasable?: boolean }): void {
    this.held.set(`${r.kind}:${r.id}`, { kind: r.kind, id: r.id, heldSince: this.now().toISOString(), releasable: r.releasable });
    this.dirty = true;
  }
  releaseResource(kind: string, id: string): void { if (this.held.delete(`${kind}:${id}`)) this.dirty = true; }
  /** The module reports its own failure (e.g. a drain it could not complete); cleared by passing null. */
  /** The code of the module-reported error, or null. */
  get errorCode(): string | null { return this.errorReason?.code ?? null; }
  setError(error: ErrorReason | null): void { this.errorReason = error; this.dirty = true; }

  private operationalNow(): Operational {
    if (this.errorReason) return "error";
    const releasable = [...this.held.values()].filter((r) => r.releasable !== false).length;
    return deriveOperational({ admission: this.lastAdmission, inFlight: this.work.size, releasableResources: releasable, previous: this.previous });
  }

  /**
   * RC-12 report. While fenced it writes only while in-flight work exists (completing in-flight work is the only fenced DB
   * access); at in_flight=0 it opens the DB zero times and keeps the pending state in memory until the fence lifts.
   */
  async report(): Promise<void> {
    const operational = this.operationalNow();
    const items = [...this.work].map((w) => w.item);
    const resources = [...this.held.values()];
    const signature = JSON.stringify([operational, items, resources.map((r) => `${r.kind}:${r.id}`), this.errorReason?.code ?? null]);
    if (signature !== this.lastSignature) this.dirty = true;
    // RC-4: fenced and no in-flight work => zero DB access, even when a report is pending; the pending state stays in memory
    // (dirty) and the next report after the fence lifts publishes it.
    if (this.fenced() && this.work.size === 0) return;
    const t = this.now();
    await this.opts.withDb((db) => reportState(db, {
      moduleKey: this.opts.moduleKey, operational, inFlight: items.length, inFlightItems: items, resources,
      pid: this.opts.pid ?? process.pid, instanceId: this.opts.instanceId ?? null, error: this.errorReason, observedAt: t,
    }, t));
    this.previous = operational;
    this.lastSignature = signature;
    this.dirty = false;
  }

  /** Liveness only; suppressed while fenced (RC-4). */
  async heartbeat(): Promise<void> {
    if (this.fenced()) return;
    await this.opts.withDb((db) => storeHeartbeat(db, this.opts.moduleKey, this.now()));
  }
}
