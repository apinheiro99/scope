// Pure draft <-> PATCH mapping of the onboarding alert thresholds card (Taiga SCOPE Task #737). Framework-free so it is testable without a browser.
import type { OnboardingAlertThresholds } from "./maintenance";

export type Draft = { starvation: string; gap: string; queueOn: boolean; queue: string; lowOn: boolean; lowPct: string; lowMin: string; succOn: boolean; succ: string };
export const toDraft = (a: OnboardingAlertThresholds): Draft => ({
  starvation: String(a.executionStarvationMinutes), gap: String(a.coverageGapIntervals),
  queueOn: a.queueDepthWarning !== null, queue: a.queueDepthWarning === null ? "" : String(a.queueDepthWarning),
  lowOn: a.lowSlotUtilization !== null, lowPct: a.lowSlotUtilization ? String(a.lowSlotUtilization.thresholdPercent) : "", lowMin: a.lowSlotUtilization ? String(a.lowSlotUtilization.durationMinutes) : "",
  succOn: a.successRatioWarning !== null, succ: a.successRatioWarning === null ? "" : String(a.successRatioWarning),
});
export type DirtyKey = "starvation" | "gap" | "queue" | "low" | "succ";
export type AlertPatch = Partial<Record<"executionStarvationMinutes" | "coverageGapIntervals" | "queueDepthWarning" | "lowSlotUtilization" | "successRatioWarning", unknown>>;
const blank = (v: string) => v.trim() === "";
/** Builds the PATCH from the edited fields only; typed values are sent as typed (the server rejects what is not valid and its reason is shown). */
export function toPatch(d: Draft, dirty: ReadonlySet<DirtyKey>): AlertPatch {
  const p: AlertPatch = {};
  if (dirty.has("starvation")) p.executionStarvationMinutes = Number(d.starvation);
  if (dirty.has("gap")) p.coverageGapIntervals = Number(d.gap);
  if (dirty.has("queue")) p.queueDepthWarning = d.queueOn ? Number(d.queue) : null;
  if (dirty.has("low")) p.lowSlotUtilization = d.lowOn ? { thresholdPercent: Number(d.lowPct), durationMinutes: Number(d.lowMin) } : null;
  if (dirty.has("succ")) p.successRatioWarning = d.succOn ? Number(d.succ) : null;
  return p;
}
/** An enabled threshold with an empty field is not sent yet: the user is still typing it. */
export const incomplete = (d: Draft, dirty: ReadonlySet<DirtyKey>) =>
  (dirty.has("queue") && d.queueOn && blank(d.queue)) || (dirty.has("low") && d.lowOn && (blank(d.lowPct) || blank(d.lowMin))) || (dirty.has("succ") && d.succOn && blank(d.succ));

