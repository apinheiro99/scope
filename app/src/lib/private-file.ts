// private-file.ts — where the person's own files live and the one safe way to replace them.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");

/** Absolute path of a file of the person, read at call time so a test can point SCOPE_PRIVATE_DIR at a sandbox. */
export function privatePath(...parts: string[]): string {
  return path.join(process.env.SCOPE_PRIVATE_DIR || APP_ROOT, ...parts);
}

/** Writes a temporary file beside the target and renames it, so a crash never leaves half a file. */
export function atomicWrite(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, file);
}

/** Atomic write that first keeps the current content as `<file>.bak-<timestamp>`. */
export function atomicWriteWithBackup(file: string, content: string): void {
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (current.trim()) writeFileSync(`${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`, current, "utf8");
  atomicWrite(file, content);
}
