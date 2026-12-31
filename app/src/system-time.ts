// src/system-time.ts — the ONE definition of "which operational day / wall clock is it" for server-side code.
// SCOPE has no timezone configuration (Taiga SCOPE Task #879): the server/container operating-system clock is the only
// authority. "Today", wall-clock schedules, log day files and local stamps use the process's own local time directly; DST is
// the OS runtime's business. There is no database read, cache, override or refresh here — this module is pure.
// Persisted technical instants stay UTC ISO; what a person reads and every calendar-day decision uses the server clock.

/** The operational calendar day (YYYY-MM-DD) of an instant, on the server clock. */
export function systemDay(at: Date | number = new Date()): string {
  const d = typeof at === "number" ? new Date(at) : at;
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${String(d.getFullYear()).padStart(4, "0")}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** Today's operational day (YYYY-MM-DD). `now` is injectable so tests pin an instant. */
export function systemToday(now: Date | number = new Date()): string {
  return systemDay(now);
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD); null when either is not a real calendar date. */
export function calendarDaysBetween(from: string, to: string): number | null {
  const a = dayToUtcMs(from);
  const b = dayToUtcMs(to);
  return a === null || b === null ? null : Math.round((b - a) / 86_400_000);
}

/** `day` moved by `n` calendar days (negative allowed); null when `day` is not a real calendar date. */
export function addCalendarDays(day: string, n: number): string | null {
  const ms = dayToUtcMs(day);
  return ms === null ? null : new Date(ms + n * 86_400_000).toISOString().slice(0, 10);
}

/** Pure calendar arithmetic on a date-only value: UTC midnight is only a number line here, never an instant shown to anyone. */
function dayToUtcMs(day: string): number | null {
  const m = DAY_RE.exec(day);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === day ? ms : null;
}

/** The instant at which the server wall clock of `day` (YYYY-MM-DD) reads `hour:minute[:second]` (DST resolved by the OS runtime). */
export function systemWallClockToInstant(day: string, hour: number, minute: number, second = 0): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d, hour, minute, second).getTime();
}

/** An instant written on the server clock with its real offset at that instant, e.g. `2026-10-11T23:15:00.000-04:00`. */
export function systemTimestamp(at: Date | number = new Date()): string {
  const d = typeof at === "number" ? new Date(at) : at;
  const offsetMin = -d.getTimezoneOffset();
  const abs = Math.abs(offsetMin);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const millis = String(d.getMilliseconds()).padStart(3, "0");
  return `${String(d.getFullYear()).padStart(4, "0")}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${millis}${offsetMin < 0 ? "-" : "+"}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`;
}
