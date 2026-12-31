// src/maintenance/retention.ts — bounded retention for database backups
// (Taiga SCOPE Story #285, Issue #281). One rule for manual and scheduled
// artifacts alike, applied only after a new verified backup exists.
//
// Deletion is deliberately narrow. A file is removed only when ALL hold:
//   - it is a regular file (never a symlink) named backup-YYYYMMDD-HHMMSS.dump
//     with its manifest, directly inside the backup directory;
//   - the artifact still matches its manifest byte for byte (deep check);
//   - it is older than the retention window;
//   - it is not protected (the seed) and it is not the newest valid backup;
//   - at least one newer valid backup exists.
// Anything else (damaged, orphaned, unreadable, unknown files) is left alone
// and reported, never deleted.
import fs from "node:fs";
import path from "node:path";
import { listBackups } from "./backup.ts";

export interface PruneResult {
  deleted: string[];
  /** Valid backups kept (inside the window, protected, or the last good one). */
  kept: number;
  errors: string[];
}

const NAME_RE = /^backup-\d{8}-\d{6}\.dump$/;

export function pruneBackups(dir: string, opts: { retentionDays: number; now?: Date }): PruneResult {
  const now = opts.now ?? new Date();
  const cutoff = now.getTime() - opts.retentionDays * 24 * 60 * 60 * 1000;
  const result: PruneResult = { deleted: [], kept: 0, errors: [] };
  const valid = listBackups(dir, { deep: true }).filter((e) => e.valid && e.manifest);
  // listBackups is newest first: the first valid entry is the last good backup.
  const dirReal = fs.realpathSync(dir);
  valid.forEach((entry, index) => {
    const manifest = entry.manifest!;
    const old = Date.parse(manifest.createdAtUtc) < cutoff;
    if (!old || manifest.protected || index === 0) {
      result.kept++;
      return;
    }
    try {
      const artifact = safeFile(dirReal, entry.name, NAME_RE);
      const manifestFile = safeFile(dirReal, entry.name.replace(/\.dump$/, ".json"), /^backup-\d{8}-\d{6}\.json$/);
      fs.rmSync(artifact);
      fs.rmSync(manifestFile);
      result.deleted.push(entry.name);
    } catch (err) {
      result.kept++;
      result.errors.push(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return result;
}

/** Resolves `name` inside `dirReal`, refusing anything that is not a plain file directly in that directory. */
function safeFile(dirReal: string, name: string, pattern: RegExp): string {
  if (!pattern.test(name) || path.basename(name) !== name) throw new Error(`unexpected file name ${name}`);
  const file = path.join(dirReal, name);
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`${name} is not a regular file`);
  if (path.dirname(fs.realpathSync(file)) !== dirReal) throw new Error(`${name} resolves outside the backup directory`);
  return file;
}
