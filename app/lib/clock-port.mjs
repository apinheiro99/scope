// lib/clock-port.mjs — ClockPort: the domain port stores use for "now",
// instead of calling `new Date()` directly (ADR-0031, Taiga SCOPE Story #3
// Task #18). This is NOT a DbDriver helper — DbDriver stays clock-agnostic;
// stores accept an optional ClockPort and default to systemClock, so no
// existing caller has to change while tests can inject a fixed clock to get
// a deterministic, assertable timestamp.
//
// Contract: a ClockPort exposes one method, `nowIso()`, returning the
// current instant as an ISO-8601 UTC string (`Date.prototype.toISOString()`
// always renders UTC, offset `Z`) — the exact shape every persisted
// timestamp column in this codebase stores as TEXT.

/** @typedef {{ nowIso: () => string }} ClockPort */

/** @type {ClockPort} The real clock — default for every store parameter below. */
export const systemClock = { nowIso: () => new Date().toISOString() };

/**
 * Build a ClockPort that always returns the same instant — for tests that
 * need a deterministic, assertable timestamp regardless of the machine's
 * local timezone.
 * @param {string|Date} [at] - Instant to freeze at; defaults to now, captured once.
 * @returns {ClockPort}
 */
export function fixedClock(at = new Date()) {
  const iso = new Date(at).toISOString();
  return { nowIso: () => iso };
}
