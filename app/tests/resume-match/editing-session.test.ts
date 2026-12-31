// The resume screen saves at every pause. A version nobody scored is rewritten; a score is only stored for the text it was computed from.
import { pass, fail } from '../helpers.mjs';
import { createHermeticDb } from '../support/hermetic-db.ts';
import { DbDriver } from '../../src/db/driver.ts';
import { hashResume, ResumeStore } from '../../src/resume-match/resume-store.ts';
import { saveMatches } from '../../src/resume-match/match-store.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const hermetic = createHermeticDb({ prefix: 'scope-resume-edit-' });
try {
  const db = new DbDriver(hermetic.path);
  const store = new ResumeStore(db);
  const now = new Date().toISOString();
  await db.exec("INSERT INTO postings (id, title, created_at, updated_at) VALUES (1, 'Engineer', ?, ?)", [now, now]);
  const match = { postingId: 1, factsId: 1, status: 'scored' as const, percent: 50, explanation: {} as never };
  const scored = async () => (await db.query('SELECT 1 FROM posting_matches')).length;
  const { id, versionId } = await store.create('Main', '# one');

  const typed = await store.saveContent(id, '# two', { editing: true });
  check(typed.version === 1 && typed.versionId === versionId && typed.content === '# two', 'edits of a version nobody scored stay in it');
  await saveMatches(db, versionId, 'v', hashResume('# one'), [match]);
  check(await scored() === 0, 'a score computed from replaced text is not stored');
  await saveMatches(db, versionId, 'v', typed.contentHash, [match]);
  const next = await store.saveContent(id, '# three', { editing: true });
  check(await scored() === 1 && next.version === 2 && next.versionId !== versionId, 'a scored version keeps its text; the edit is a new version');
  check((await store.saveContent(id, '# four')).version === 3, 'an edit from outside the editor is always a new version');
  // A resume that is not active is never scored: a text left alone must still survive the next edit.
  await db.exec('UPDATE resume_versions SET created_at = ? WHERE version = 3', ['2026-01-01T00:00:00.000Z']);
  const later = await store.saveContent(id, '# five', { editing: true });
  check(later.version === 4 && (await store.hasVersion(hashResume('# four'))), 'typing after a pause keeps the text that was there');
  check((await store.saveContent(id, '# six', { editing: true })).version === 4, 'and then stays in the new version');
} finally {
  await hermetic.dispose();
}
