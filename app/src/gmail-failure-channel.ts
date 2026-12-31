// src/gmail-failure-channel.ts — dedicated structured child -> scheduler
// channel for the original cause of a failed Gmail Intake run (Taiga SCOPE
// Story #41 / Task #49).
//
// The failure CLASS is authoritative from the child's exit code
// (`exitCodeToFailureClass`). This channel only carries the human cause text.
// It is a private temp file whose path the scheduler passes in
// EMAIL_INTAKE_FAILURE_FILE, because an extra stdio fd does not survive the
// `tsx` wrapper (verified: a write to fd 3 from the wrapped child fails with
// EINVAL). Stdout/stderr and the jsonl logs are never read for this: ADR-0033
// forbids a log as an operational fact source. The scheduler stays the single
// writer of scheduler_occurrences; the child never touches that table.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redact } from "./logger.ts";
import { isFailureClass, type FailureClass } from "./gmail-failure.ts";

export const FAILURE_FILE_ENV = "EMAIL_INTAKE_FAILURE_FILE";
const MAX_MESSAGE_CHARS = 2000;

export interface FailureDetail {
  class: FailureClass;
  message: string;
}

/** Child side: report the failure on the channel. No-op when no channel is configured (manual runs). */
export function writeFailureDetail(detail: FailureDetail, file: string | undefined = process.env[FAILURE_FILE_ENV]): void {
  if (!file) return;
  const safe = redact({ class: detail.class, message: detail.message.slice(0, MAX_MESSAGE_CHARS) });
  writeFileSync(file, JSON.stringify(safe), { mode: 0o600 });
}

/** Scheduler side: read and validate what the child reported; null if nothing usable was written. */
export function readFailureDetail(file: string): FailureDetail | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (raw.trim() === "") return null;
  try {
    const parsed = JSON.parse(raw) as { class?: unknown; message?: unknown };
    if (!isFailureClass(parsed.class) || typeof parsed.message !== "string") return null;
    return { class: parsed.class, message: parsed.message.slice(0, MAX_MESSAGE_CHARS) };
  } catch {
    return null;
  }
}

export interface FailureChannel {
  file: string;
  cleanup(): void;
}

/** Scheduler side: a private (0700 dir) channel file for one child run. */
export function createFailureChannel(): FailureChannel {
  const dir = mkdtempSync(path.join(tmpdir(), "gmail-intake-failure-"));
  return { file: path.join(dir, "failure.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
