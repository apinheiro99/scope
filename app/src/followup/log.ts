// log.ts — the one owner of changes to data/follow-ups.md: logged follow-ups (table rows) and pinned next dates (`- next #N` lines),
// both read by cadence.ts. Every change is a read-modify-write under the follow-ups file lock shared with the CLI seeder.
import { existsSync, readFileSync } from "node:fs";
import { ActionError } from "../lib/action-error.ts";
import { atomicWrite, privatePath } from "../lib/private-file.ts";
import { systemToday } from "../system-time.ts";
import { isRealCalendarDate } from "./cadence.ts";

// seed.ts owns the lock. A non-literal specifier keeps that untyped legacy script out of this project's type check.
const SEED_MODULE: string = "./seed.ts";
const { withFollowupsLock } = (await import(SEED_MODULE)) as {
  withFollowupsLock: <T>(followupsPath: string, fn: () => T, options?: { timeoutMs: number }) => Promise<T>;
};

export const FOLLOWUP_CHANNELS = ["Email", "LinkedIn", "Phone", "Other"] as const;
export type FollowupChannel = (typeof FOLLOWUP_CHANNELS)[number];

export type NewFollowup = {
  appNum: number;
  company: string;
  role?: string;
  date?: string;
  channel?: FollowupChannel;
  contact?: string;
  notes?: string;
};

/** An HTTP caller should hear "busy" quickly instead of waiting the CLI's full minute. */
const LOCK_WAIT_MS = 5_000;
const EMPTY_LOG = "# Follow-ups\n\n";
const TABLE_HEADER = "| num | appNum | date | company | role | channel | contact | notes |\n|---|---|---|---|---|---|---|---|\n";

const logFile = (): string => privatePath("data", "follow-ups.md");
const readLog = (): string => (existsSync(logFile()) ? readFileSync(logFile(), "utf8") : EMPTY_LOG);
const endWithNewline = (text: string): string => (text.endsWith("\n") ? text : `${text}\n`);
const firstCell = (line: string): string => (line.startsWith("|") ? (line.split("|")[1]?.trim() ?? "") : "");
const rowNumber = (line: string): number => (/^\d+$/.test(firstCell(line)) ? Number(firstCell(line)) : 0);
/** A table cell is one line without pipes. */
const cell = (value = "", max = Infinity): string => value.replace(/[\r\n]+/g, " ").replace(/\|/g, "/").trim().slice(0, max);
const isPinOf = (appNum: number) => (line: string): boolean => new RegExp(`^-\\s+next\\s+#${appNum}\\s`, "i").test(line);

/** An impossible date in the log would break the cadence calculation. */
function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRealCalendarDate(date)) throw new ActionError(400, "date must be a real calendar date (YYYY-MM-DD)");
}

async function changeLog<T>(change: (current: string) => { next: string; result: T }): Promise<T> {
  try {
    return await withFollowupsLock(logFile(), () => {
      const { next, result } = change(readLog());
      atomicWrite(logFile(), next);
      return result;
    }, { timeoutMs: LOCK_WAIT_MS });
  } catch (error) {
    if ((error as { code?: string }).code === "LOCK_TIMEOUT") throw new ActionError(409, "follow-ups file is busy — try again in a moment", 1);
    throw error;
  }
}

export async function logFollowup(entry: NewFollowup) {
  const { appNum, date = systemToday(), channel = "Other" } = entry;
  assertDate(date);
  const company = cell(entry.company, 80);
  if (!company) throw new ActionError(400, "company required");
  return changeLog((current) => {
    const lines = current.split("\n");
    const num = Math.max(0, ...lines.map(rowNumber)) + 1;
    // Files created by the CLI name the first column "#".
    const header = lines.some((line) => /^(num|#)$/i.test(firstCell(line))) ? "" : TABLE_HEADER;
    const row = `| ${num} | ${appNum} | ${date} | ${company} | ${cell(entry.role, 80)} | ${channel} | ${cell(entry.contact, 120)} | ${cell(entry.notes)} |\n`;
    return { next: endWithNewline(current) + header + row, result: { num, appNum, date, channel } };
  });
}

export async function removeFollowup(num: number) {
  return changeLog((current) => {
    const lines = current.split("\n");
    const index = lines.findIndex((line) => rowNumber(line) === num);
    if (index === -1) throw new ActionError(404, `follow-up #${num} not found`);
    return { next: lines.filter((_line, i) => i !== index).join("\n"), result: { num } };
  });
}

export async function pinNextFollowup(appNum: number, date: string) {
  assertDate(date);
  return changeLog((current) => {
    const others = current.split("\n").filter((line) => !isPinOf(appNum)(line)).join("\n");
    return { next: `${endWithNewline(others)}- next #${appNum} ${date} (set ${systemToday()})\n`, result: { appNum, date } };
  });
}

export async function unpinNextFollowup(appNum: number) {
  return changeLog((current) => {
    const lines = current.split("\n");
    const others = lines.filter((line) => !isPinOf(appNum)(line));
    if (others.length === lines.length) throw new ActionError(404, `no pinned next-date for application #${appNum}`);
    return { next: others.join("\n"), result: { appNum } };
  });
}
