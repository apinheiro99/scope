// GENERATED MIRROR of src/lib/operational/format-time.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// Timestamp formatting shared by Health, Dashboard, and Config (Taiga #366/#370/#375, Task #879).
// Product rule: never show raw ISO/Z/milliseconds as the primary text in the UI, always show seconds and an explicit offset label
// ("Today, 5:00:04 PM UTC-04:00" / "Aug 28, 2026, 9:00:04 PM UTC"). The wall clock is the one the SERVER stamped into the value
// (system-clock.ts), never the browser's. Raw ISO stays available for tooltips/"Raw evidence" only, via rawTimestamp().
import { MONTHS_SHORT, offsetLabel, offsetMinutesOf, wallParts } from "./system-clock.ts";

/** Wall-clock text "h:mm:ss AM" from fields. */
function clock(p: { hour: number; minute: number; second: number }): string {
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")} ${p.hour < 12 ? "AM" : "PM"}`;
}

const key = (p: { year: number; month: number; day: number }) => p.year * 10_000 + p.month * 100 + p.day;

/** Human rendering for a value already known to be a valid ISO timestamp or the special string "unknown"/"—". Returns "Unknown"
 *  for anything unparseable instead of guessing. Always includes seconds and an explicit offset label ("UTC" or "UTC-04:00"), never
 *  a bare "Today, 5:00 PM", and never the browser's timezone: a timestamp that carries the server's offset (server-local ISO) is shown
 *  as that wall clock; a UTC `Z` instant is shown as UTC. `asOf` is the server-stamped "now" of the same screen (it carries the server
 *  offset): when given, Today/Tomorrow/Yesterday are decided against it, never the browser clock. */
export function humanizeTimestamp(iso: string | null | undefined, asOf?: string | null): string {
  if (!iso || iso === "unknown" || iso === "—") return "Unknown";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "Unknown";
  const off = offsetMinutesOf(iso) ?? 0;
  const p = wallParts(t, off);
  const time = `${clock(p)} ${offsetLabel(off)}`;
  const asOfMs = asOf ? Date.parse(asOf) : NaN;
  const asOfOff = offsetMinutesOf(asOf);
  if (!Number.isNaN(asOfMs) && asOfOff !== null) {
    const k = key(p);
    const today = key(wallParts(asOfMs, off));
    if (k === today) return `Today, ${time}`;
    const next = wallParts(asOfMs + 24 * 3_600_000, off);
    const prev = wallParts(asOfMs - 24 * 3_600_000, off);
    if (k === key(next)) return `Tomorrow, ${time}`;
    if (k === key(prev)) return `Yesterday, ${time}`;
  }
  return `${MONTHS_SHORT[p.month - 1]} ${p.day}, ${p.year}, ${time}`;
}

/** Raw ISO string for tooltips / "Raw evidence" sections — never the primary
 *  text in the main UI. */
export function rawTimestamp(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  return iso;
}
