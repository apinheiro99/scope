// GENERATED MIRROR of src/lib/operational/system-clock.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// System clock for the web app (Taiga SCOPE Task #879): SCOPE has no timezone setting and the web app owns no zone. The server/container
// clock is the only authority and reaches the UI as SERVER-ORIGINATED values: ISO timestamps that carry the server's UTC offset
// (e.g. the `asOf` stamped on /schedulers: 2026-10-31T06:30:00.000-04:00). Helpers here work on an explicit `utcOffsetMinutes` taken from
// such a value (offsetMinutesOf). With none given they use the Next SERVER process's own clock when running on the server and UTC
// (rendered with an explicit "UTC" label) in the browser: the browser's own timezone is never consulted. No global, provider, cache or
// request. The server-side twin is src/system-time.ts.

/** UTC offset in minutes carried by a server-stamped ISO timestamp (`...-04:00`); `Z` is 0; null when it carries none. */
export function offsetMinutesOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const m = /(Z|([+-])(\d{2}):(\d{2}))$/.exec(iso);
  if (!m) return null;
  if (m[1] === "Z") return 0;
  return (m[2] === "-" ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4]));
}

/** Short label for an offset: "UTC" for 0, "UTC-04:00" otherwise. Never a guessed zone name. */
export function offsetLabel(offsetMin: number): string {
  if (offsetMin === 0) return "UTC";
  const abs = Math.abs(offsetMin);
  return `UTC${offsetMin < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** The offset to use when the caller has none: the Next server process's own offset at that instant, or UTC in the browser. */
function defaultOffset(atMs: number): number {
  return typeof window === "undefined" ? -new Date(atMs).getTimezoneOffset() : 0;
}

export const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Wall-clock fields of an instant at a given offset (read from a shifted UTC date; no zone database involved). */
export function wallParts(at: Date | number, utcOffsetMinutes?: number): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  const ms = typeof at === "number" ? at : at.getTime();
  const d = new Date(ms + (utcOffsetMinutes ?? defaultOffset(ms)) * 60_000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), weekday: d.getUTCDay() };
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** The calendar day (YYYY-MM-DD) of an instant on the server clock. */
export function systemDay(at: Date | number = new Date(), utcOffsetMinutes?: number): string {
  const p = wallParts(at, utcOffsetMinutes);
  return `${String(p.year).padStart(4, "0")}-${p2(p.month)}-${p2(p.day)}`;
}

/** Minutes since local midnight (server clock) for an instant: the wall clock a person reads. */
export function systemMinutesOfDay(at: Date | number = new Date(), utcOffsetMinutes?: number): number {
  const p = wallParts(at, utcOffsetMinutes);
  return p.hour * 60 + p.minute;
}

/** `day` (YYYY-MM-DD) moved by `n` calendar days; pure calendar arithmetic. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** A human date label for an instant on the server clock, e.g. "Sunday, Oct 11". */
export function systemDateLabel(at: Date | number = new Date(), utcOffsetMinutes?: number): string {
  const p = wallParts(at, utcOffsetMinutes);
  return `${WEEKDAYS[p.weekday]}, ${MONTHS_SHORT[p.month - 1]} ${p.day}`;
}

/** The instant at which the server wall clock of `day` reads `hour:minute`. With no offset: the Next server's own (DST-resolved by the OS) or UTC in the browser. */
export function systemWallClockToInstant(day: string, hour: number, minute: number, utcOffsetMinutes?: number): number {
  const [y, m, d] = day.split("-").map(Number);
  if (utcOffsetMinutes === undefined && typeof window === "undefined") return new Date(y, m - 1, d, hour, minute).getTime();
  return Date.UTC(y, m - 1, d, hour, minute) - (utcOffsetMinutes ?? 0) * 60_000;
}
