// lib/tracker-write.ts — DB-first read and write path for the applications tracker
// (ADR-0008 in Atlas; Taiga SCOPE Task #839). The database is the ONLY source of
// truth for the tracker; data/applications.md is a generated, export-only view,
// regenerated FROM the database on every write and never read back.
// readTrackerText() below is how every writer and text-parsing reader gets the table.
//
// set-status.ts and merge-tracker.mjs keep 100% of their existing
// matching/validation/row-rebuild logic — they still compute the new full
// markdown text exactly as before. The ONLY thing that changes is the final
// persistence step: instead of `writeFileAtomic(APPS_FILE, text)`, they call
// `writeTrackerMarkdown(text)` here, which:
//   1. parses the given text into row objects (tracker.ts's own
//      parseTrackerText — the same normalization sync already applies, now
//      also capturing any extra Via/Location/URL/... column per row plus the
//      tracker's actual header line, so a non-canonical layout round-trips
//      losslessly instead of being silently collapsed to 9 columns),
//   2. writes those rows into the DB as the new applications/status_events
//      state (a full transactional rebuild, same as tracker.ts's own sync),
//   3. re-renders markdown FROM the DB (tracker.ts's renderMarkdownFromDb,
//      using the stored header layout) and writes THAT to disk — so the file
//      on disk is always a byte-exact reflection of the DB, never an
//      independently-authored copy.
// If a caller's `text` and the DB-rendered result differ (they shouldn't,
// since rendering is deterministic from the same rows), what lands on disk
// is always the DB's version — the file cannot silently drift from the DB.

// @ts-expect-error no .d.ts for this untyped .mjs lib
import { writeFileAtomic } from '../src/tracker/utils.mjs';
import {
  MD_PATH, loadStates, parseTrackerText, applyAppsToDb, renderMarkdownFromDb, openDb as openTrackerDb,
  type TrackerApp, type TrackerDiagnostics,
} from '../src/tracker/service.ts';

/**
 * The DB-first write: given the full NEW markdown text a caller (set-status.ts,
 * merge-tracker.mjs) has already computed via its own row-rebuild logic,
 * persist it by writing the DB first and regenerating the file from the DB.
 * Runs inside the caller's own held tracker lock — this function does not
 * acquire one itself.
 * @param opts writeFile defaults true; set false for a DB-only write (e.g. a
 *   caller that will write the file itself, or a dry-run check).
 */
export async function writeTrackerMarkdown(
  newMarkdownText: string,
  { writeFile = true, mdPath = MD_PATH }: { writeFile?: boolean; mdPath?: string } = {},
): Promise<{ apps: TrackerApp[]; diag: TrackerDiagnostics; rendered: string }> {
  const states = loadStates();
  const { apps, diag, headerLine } = parseTrackerText(newMarkdownText, states, { preserveEmpty: true });
  if (diag.duplicateIds.length > 0) {
    // Fail closed rather than silently renumber a real row (see
    // parseTrackerText's comment) — same "fail closed on ambiguity"
    // philosophy set-status.ts itself already applies to matching (#2348).
    const dupes = [...new Set(diag.duplicateIds)].join(', ');
    throw new Error(
      `Tracker # ${dupes} appears on more than one row — the database requires unique tracker numbers. `
      + 'Resolve the duplicate by hand (renumber one row) before this write can proceed; nothing was changed.',
    );
  }
  const db = await openTrackerDb();
  try {
    await applyAppsToDb(db, apps, { headerLine });
    const rendered = await renderMarkdownFromDb(db);
    if (writeFile) writeFileAtomic(mdPath, rendered);
    return { apps, diag, rendered };
  } finally {
    await db.close();
  }
}

/**
 * The tracker table as Markdown text, rendered FROM the database. This is what every writer
 * and text-parsing reader consumes instead of reading data/applications.md: the file is an
 * export-only view, so editing it can never change canonical state.
 */
export async function readTrackerText(dbPath?: string): Promise<string> {
  const db = await openTrackerDb(dbPath);
  try {
    return await renderMarkdownFromDb(db);
  } finally {
    await db.close();
  }
}
