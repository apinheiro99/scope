// Owner of the resumes: named personas with numbered versions, exactly one of them active.
import { createHash } from "node:crypto";
import type { DbDriver } from "../db/driver.ts";
import { EDIT_QUIET_MS } from "./background-run.ts";

export interface ResumeSummary { id: number; name: string; version: number; active: boolean; archived: boolean; updatedAt: string }
export interface Resume extends ResumeSummary { versionId: number; content: string; contentHash: string }

export type ResumeErrorCode = "not_found" | "invalid" | "conflict";
export const RESUME_HTTP_STATUS: Record<ResumeErrorCode, number> = { invalid: 400, not_found: 404, conflict: 409 };
export class ResumeError extends Error {
  readonly code: ResumeErrorCode;
  constructor(code: ResumeErrorCode, message: string) {
    super(message);
    this.name = "ResumeError";
    this.code = code;
  }
}

export const MAX_RESUME_BYTES = 200_000;
const MAX_NAME_LENGTH = 80;

const CURRENT_SQL = `
  SELECT r.id AS id, r.name AS name, v.version AS version, a.resume_id IS NOT NULL AS active, r.archived AS archived,
         r.updated_at AS "updatedAt", v.id AS "versionId", v.content AS content, v.content_hash AS "contentHash"
    FROM resumes r
    JOIN resume_versions v ON v.resume_id = r.id AND v.version = (SELECT MAX(version) FROM resume_versions WHERE resume_id = r.id)
    LEFT JOIN active_resume a ON a.resume_id = r.id`;

/** Scalar subquery: the current version of the active resume. */
export const ACTIVE_RESUME_VERSION_SQL = `(SELECT rv.id FROM active_resume ar JOIN resume_versions rv ON rv.resume_id = ar.resume_id ORDER BY rv.version DESC LIMIT 1)`;

export function hashResume(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export class ResumeStore {
  private readonly db: DbDriver;
  constructor(db: DbDriver) { this.db = db; }

  async list(): Promise<ResumeSummary[]> {
    const rows = await this.select("ORDER BY r.archived, r.name");
    return rows.map(({ id, name, version, active, archived, updatedAt }) => ({ id, name, version, active, archived, updatedAt }));
  }

  async get(id: number): Promise<Resume> {
    const [resume] = await this.select("WHERE r.id = ?", [id]);
    if (!resume) throw new ResumeError("not_found", `resume ${id} does not exist`);
    return resume;
  }

  async active(): Promise<Resume | null> {
    return (await this.select("WHERE a.resume_id IS NOT NULL"))[0] ?? null;
  }

  /** Whether any version of the resume, or of any resume when no id is given, has this content. */
  async hasVersion(contentHash: string, resumeId?: number): Promise<boolean> {
    const rows = resumeId === undefined
      ? await this.db.query("SELECT 1 FROM resume_versions WHERE content_hash = ? LIMIT 1", [contentHash])
      : await this.db.query("SELECT 1 FROM resume_versions WHERE content_hash = ? AND resume_id = ? LIMIT 1", [contentHash, resumeId]);
    return rows.length > 0;
  }

  /** The first resume becomes the active one. */
  async create(name: string, content: string): Promise<Resume> {
    const validName = await this.availableName(name);
    const validContent = requireContent(content);
    const id = await this.db.transaction(async (tx) => {
      const now = new Date().toISOString();
      const [created] = await tx.query<{ id: number }>("INSERT INTO resumes (name, created_at, updated_at) VALUES (?, ?, ?) RETURNING id", [validName, now, now]);
      await this.insertVersion(tx, created.id, 1, validContent, now);
      await tx.exec("INSERT INTO active_resume (resume_id) VALUES (?) ON CONFLICT (singleton) DO NOTHING", [created.id]);
      return created.id;
    });
    return this.get(id);
  }

  async rename(id: number, name: string): Promise<Resume> {
    await this.db.exec("UPDATE resumes SET name = ?, updated_at = ? WHERE id = ?", [await this.availableName(name, id), new Date().toISOString(), id]);
    return this.get(id);
  }

  /**
   * Saves a new version; unchanged content keeps the current one, and with it the scores already stored. While the resume is
   * being `editing`, the version being typed (written less than EDIT_QUIET_MS ago and not scored) is rewritten instead, so
   * typing does not pile up versions and a text that was left alone is kept.
   */
  async saveContent(id: number, content: string, { editing = false } = {}): Promise<Resume> {
    const validContent = requireContent(content);
    await this.db.transaction(async (tx) => {
      // The row lock makes concurrent saves number their versions one after the other.
      await tx.query("SELECT id FROM resumes WHERE id = ? FOR UPDATE", [id]);
      const current = await this.get(id);
      if (current.contentHash === hashResume(validContent)) return;
      const now = new Date().toISOString();
      if (!editing || !(await this.rewriteTyped(tx, current.versionId, validContent, now))) await this.insertVersion(tx, id, current.version + 1, validContent, now);
      await tx.exec("UPDATE resumes SET updated_at = ? WHERE id = ?", [now, id]);
    });
    return this.get(id);
  }

  async activate(id: number): Promise<Resume> {
    if ((await this.get(id)).archived) throw new ResumeError("conflict", "an archived resume cannot be active; restore it first");
    await this.db.exec("UPDATE active_resume SET resume_id = ?", [id]);
    return this.get(id);
  }

  async setArchived(id: number, archived: boolean): Promise<Resume> {
    const resume = await this.get(id);
    if (archived && resume.active) throw new ResumeError("conflict", "the active resume cannot be archived; activate another one first");
    if (!archived) await this.availableName(resume.name, id);
    await this.db.exec("UPDATE resumes SET archived = ?, updated_at = ? WHERE id = ?", [archived, new Date().toISOString(), id]);
    return this.get(id);
  }

  private async select(clause: string, params: number[] = []): Promise<Resume[]> {
    const rows = await this.db.query<Resume>(`${CURRENT_SQL} ${clause}`, params);
    // The driver returns booleans as 0 or 1.
    return rows.map((row) => ({ ...row, active: Boolean(row.active), archived: Boolean(row.archived) }));
  }

  /** `created_at` is when the version's text was last written. */
  private async rewriteTyped(tx: DbDriver, versionId: number, content: string, now: string): Promise<boolean> {
    // The lock waits for a ranking batch being stored, so the next statement sees its scores.
    await tx.query("SELECT id FROM resume_versions WHERE id = ? FOR UPDATE", [versionId]);
    const rows = await tx.query(
      "UPDATE resume_versions SET content = ?, content_hash = ?, created_at = ? WHERE id = ? AND created_at >= ? AND NOT EXISTS (SELECT 1 FROM posting_matches WHERE resume_version_id = ?) RETURNING id",
      [content, hashResume(content), now, versionId, new Date(Date.parse(now) - EDIT_QUIET_MS).toISOString(), versionId],
    );
    return rows.length > 0;
  }

  private async insertVersion(tx: DbDriver, resumeId: number, version: number, content: string, now: string): Promise<void> {
    await tx.exec("INSERT INTO resume_versions (resume_id, version, content, content_hash, created_at) VALUES (?, ?, ?, ?, ?)", [resumeId, version, content, hashResume(content), now]);
  }

  private async availableName(raw: string, ownId: number | null = null): Promise<string> {
    const name = raw.trim();
    if (!name || name.length > MAX_NAME_LENGTH) throw new ResumeError("invalid", `a resume name has 1 to ${MAX_NAME_LENGTH} characters`);
    const taken = await this.db.query("SELECT 1 FROM resumes WHERE lower(name) = lower(?) AND NOT archived AND id <> ?", [name, ownId ?? 0]);
    if (taken.length) throw new ResumeError("conflict", `a resume named "${name}" already exists`);
    return name;
  }
}

function requireContent(content: string): string {
  if (!content.trim()) throw new ResumeError("invalid", "the resume is empty");
  if (Buffer.byteLength(content, "utf8") > MAX_RESUME_BYTES) throw new ResumeError("invalid", "the resume is over 200 KB");
  return content;
}
