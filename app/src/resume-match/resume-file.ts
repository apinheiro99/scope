// Keeps cv.md, which the evaluation and PDF tools read, equal to the active resume, and brings back edits made to it directly.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hashResume, type Resume, type ResumeStore } from "./resume-store.ts";

export const FIRST_RESUME_NAME = "Main resume";

export function resumeFilePath(): string {
  return path.resolve(process.env.SCOPE_PRIVATE_DIR ?? "", "cv.md");
}

function writeResumeFile(file: string, content: string): void {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, file);
}

/**
 * Makes the store and the file agree and returns the active resume (null when neither has one).
 * An edited file becomes a new version of the active resume. A file that holds another resume is a switch that was
 * interrupted before the file was written: the file is corrected and no resume changes.
 */
export async function syncResumeFile(store: ResumeStore, file: string): Promise<Resume | null> {
  const active = await store.active();
  const content = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!content.trim()) {
    if (active) writeResumeFile(file, active.content);
    return active;
  }
  if (!active) return store.create(FIRST_RESUME_NAME, content);

  const fileHash = hashResume(content);
  if (fileHash === active.contentHash) return active;
  if (await store.hasVersion(fileHash) && !(await store.hasVersion(fileHash, active.id))) {
    writeResumeFile(file, active.content);
    return active;
  }
  return store.saveContent(active.id, content);
}

/** Writes the active resume to the file after it was changed in the store. */
export async function publishActiveResume(store: ResumeStore, file: string): Promise<void> {
  const active = await store.active();
  if (active) writeResumeFile(file, active.content);
}
