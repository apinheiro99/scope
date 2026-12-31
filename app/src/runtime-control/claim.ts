// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// src/runtime-control/claim.ts — admission and claim in ONE transaction (Taiga SCOPE Task #752, ADR-0075 RC-1/RC-6).
// A desired-state read used for admission must not be separated from the claim it admits: otherwise Stop can commit between the
// read and the claim insert. transaction serializes writers, so either Stop commits first (the claim is refused) or the claim
// commits first (it is in-flight work, which Stop lets finish). The caller supplies the claim statement; this file knows no module.
// admitAndClaim opens a transaction, so it is for callers that own their connection (schedulers: one handle per call). A pool whose
// workers share ONE connection must not nest transactions: it uses admissionPredicate, folded into the claim statement itself.
import type { DbDriver } from "../db/driver.ts";
import { getModule } from "./store.ts";
import type { AdmissionReason } from "./types.ts";

export type AdmitAndClaimResult<T> = { admitted: true; value: T } | { admitted: false; reasons: AdmissionReason[] };

export async function admitAndClaim<T>(db: DbDriver, moduleKey: string, claim: (tx: DbDriver) => Promise<T>, now?: Date): Promise<AdmitAndClaimResult<T>> {
  return db.transaction(async (tx) => {
    const view = await getModule(tx, moduleKey, now);
    if (!view) return { admitted: false as const, reasons: ["desired_off"] as AdmissionReason[] };
    if (view.admission !== "open") return { admitted: false as const, reasons: view.admissionReasons };
    return { admitted: true as const, value: await claim(tx) };
  });
}

export interface AdmissionPredicate { sql: string; params: (string | number)[] }

/**
 * The admission decision as a SQL predicate (desired on, host desired on, no live maintenance quiesce), to be AND-ed into a single claim
 * statement (INSERT ... SELECT ... WHERE <predicate>). One statement is atomic on its own, so there is no read-then-claim window and no
 * transaction to collide with other users of a shared connection. The file-based fence is not in the DB, so callers check it first.
 */
export function admissionPredicate(moduleKey: string, nowIso: string): AdmissionPredicate {
  return {
    sql: `EXISTS (SELECT 1 FROM runtime_modules m LEFT JOIN runtime_modules h ON h.module_key = m.host_module_key
                   WHERE m.module_key = ? AND m.desired = 'on' AND (m.host_module_key IS NULL OR h.desired = 'on'))
          AND NOT EXISTS (SELECT 1 FROM runtime_quiesce_requests q WHERE q.released_at IS NULL AND q.lease_expires_at > ?)`,
    params: [moduleKey, nowIso],
  };
}
