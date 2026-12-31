// tests/followup-cadence-and-add-entry.test.mjs — followup-cadence.ts's full
// cadence engine (applied-date extraction incl. cross-reference/malformed/
// impossible-date handling, contact extraction/merge/dedup, urgency decision
// tree, next-followup-date scheduling, pin/clear directive parsing, and the
// analyze() end-to-end contract), and add-entry.mjs's CV/article-digest
// insertion + dedup (incl. non-Latin CVs, #2849) and CLI wiring.
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, copyFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, rmSync, ROOT, NODE } from './helpers.mjs';
import { seedTrackerDb } from './support/tracker-fixture.ts';

// ── 12. FOLLOW-UP CADENCE LOGIC ─────────────────────────────────

console.log('\n12. Follow-up cadence logic');

try {
  // Pin the cadence source BEFORE followup-cadence.ts is evaluated (#2268).
  // Its module-level `CADENCE = resolveCadenceConfig()` reads SCOPE_PROFILE at
  // import time and otherwise falls back to the USER's config/profile.yml - so the
  // computeUrgency / computeNextFollowupDate cases below, which encode
  // DEFAULT_CADENCE, went red on a perfectly healthy install where the user had
  // customized followup_cadence. #2446 pinned the two standalone suites this way;
  // this in-process import was the piece left over.
  //
  // The import below must stay DYNAMIC: ESM hoists static imports above every
  // statement in the file, so a static import would evaluate the module before this
  // assignment and the pin would silently do nothing.
  const CADENCE_FIXTURE = join(ROOT, 'tests', 'fixtures', 'profile-default-cadence.yml');
  const priorCadenceProfile = process.env.SCOPE_PROFILE;
  process.env.SCOPE_PROFILE = CADENCE_FIXTURE;

  let cadence;
  let cliOut = '';
  try {
    cadence = await import(pathToFileURL(join(ROOT, 'src/followup/cadence.ts')).href);

    // CLI regression: the import.meta.url guard must still let the module run as a CLI.
    // Data-independent — default mode emits the result as JSON: a `metadata` object when
    // the tracker has applications, or an `{error}` object (exit 1) when it is empty.
    // Empty output would mean the guard wrongly suppressed main().
    //
    // The pin is passed explicitly: this is a FRESH process, so it re-resolves the
    // profile on its own and would otherwise read the user's config/profile.yml no
    // matter what the parent set.
    try {
      const smokeTmp = mkdtempSync(join(tmpdir(), 'co-cadence-smoke-'));
      try {
        cliOut = execFileSync(NODE, [join(ROOT, 'src/followup/cadence.ts')], {
          cwd: ROOT,
          encoding: 'utf-8',
          timeout: PROCESS_TIMEOUT_MS,
          // The tracker is read from the database: an empty sandbox DB, never the operational one.
          env: { ...process.env, SCOPE_PROFILE: CADENCE_FIXTURE, SCOPE_TRACKER: join(smokeTmp, 'applications.md'), SCOPE_TRACKER_DB: join(smokeTmp, 'scope-test') },
        });
      } finally {
        rmSync(smokeTmp, { recursive: true, force: true });
      }
    } catch (cliErr) {
      cliOut = `${cliErr.stdout || ''}`; // exit 1 on an empty tracker is expected; keep stdout
    }
  } finally {
    // Restore immediately. followup-cadence.ts froze CADENCE at import above, so the
    // pin has already done its job, and other modules read the same variable
    // (scan.mjs, cv-templates.mjs, providers/_profile-keywords.mjs)
    // - later sections must not silently inherit the fixture.
    if (priorCadenceProfile === undefined) delete process.env.SCOPE_PROFILE;
    else process.env.SCOPE_PROFILE = priorCadenceProfile;
  }

  // Guard the pin itself: if it ever stops taking effect, the two cadence-dependent
  // blocks below revert to silently asserting against whatever the developer happens
  // to have configured. This fails loudly instead.
  //
  // The module-private CADENCE isn't exported, but resolveCadenceConfig() with no
  // arguments re-reads the same module-level PROFILE_FILE that CADENCE was built
  // from - which was resolved from SCOPE_PROFILE at import time. So this is a
  // faithful proxy for "the pin was in place when the module was evaluated".
  {
    const pinned = cadence.resolveCadenceConfig();
    const drift = Object.keys(cadence.DEFAULT_CADENCE)
      .filter((k) => pinned[k] !== cadence.DEFAULT_CADENCE[k]);
    if (drift.length === 0) {
      pass('section 12 pins SCOPE_PROFILE, so cadence resolves to the documented defaults');
    } else {
      fail(`section 12 cadence pin did not take effect - drifted keys: ${drift.join(', ')} (got ${JSON.stringify(pinned)})`);
    }
  }
  let cliJson = null;
  try { cliJson = JSON.parse(cliOut.trim()); } catch { /* leave null → fail below */ }
  if (cliJson && typeof cliJson === 'object' && ('metadata' in cliJson || 'error' in cliJson)) {
    pass('CLI still executes under the import.meta.url guard (emits result JSON)');
  } else {
    fail('CLI produced no structured JSON when run directly — import.meta.url guard may be broken');
  }

  // Date helpers
  if (cadence.addDays(cadence.parseDate('2026-05-01'), 7) === '2026-05-08') {
    pass('addDays advances a parsed date by N days (UTC)');
  } else {
    fail(`addDays produced ${cadence.addDays(cadence.parseDate('2026-05-01'), 7)}`);
  }
  if (cadence.daysBetween(cadence.parseDate('2026-05-01'), cadence.parseDate('2026-05-08')) === 7) {
    pass('daysBetween counts whole days between two dates');
  } else {
    fail('daysBetween miscounted');
  }
  if (cadence.parseDate('not-a-date') === null && cadence.parseDate('2026-05-01') instanceof Date) {
    pass('parseDate rejects malformed input and accepts ISO dates');
  } else {
    fail('parseDate validation wrong');
  }

  // extractContacts — recorded outreach is usually a NAME (LinkedIn produces no
  // email), so an email-only parser reports contacts: [] for rows that do have a
  // human attached. "no contact" then reads identically to "contact with no
  // email on file", which inverts the meaning of the field.
  {
    const nameOnly = cadence.extractContacts('reached out to recruiter Julia Masera (LinkedIn)');
    if (nameOnly.length === 1 && nameOnly[0].name === 'Julia Masera' && nameOnly[0].email === null) {
      pass('extractContacts finds a name-only contact with no email on file');
    } else {
      fail(`extractContacts name-only got ${JSON.stringify(nameOnly)}`);
    }
    if (nameOnly[0] && nameOnly[0].channel === 'linkedin') {
      pass('extractContacts carries the channel through when the notes name one');
    } else {
      fail(`extractContacts should report channel 'linkedin', got ${JSON.stringify(nameOnly[0])}`);
    }

    const emailed = cadence.extractContacts('Emailed Jane Doe at jane.doe@acme.com');
    if (emailed.length === 1 && emailed[0].email === 'jane.doe@acme.com' && emailed[0].channel === 'email') {
      pass('extractContacts still resolves an email contact (regression)');
    } else {
      fail(`extractContacts email-case got ${JSON.stringify(emailed)}`);
    }

    if (cadence.extractContacts('On-archetype fit; no submission yet').length === 0) {
      pass('extractContacts reports no contact when the notes carry none');
    } else {
      fail('extractContacts should find nothing in notes with no outreach');
    }

    // A bare capitalized word pair must not be mistaken for a contact — only a
    // named outreach verb qualifies, or the field fills with company names.
    if (cadence.extractContacts('Strong fit for Acme Corp; Series B').length === 0) {
      pass('extractContacts does not treat a capitalized company name as a contact');
    } else {
      fail(`extractContacts false-positived on a company name: ${JSON.stringify(cadence.extractContacts('Strong fit for Acme Corp; Series B'))}`);
    }

    // MULTIPLICITY: two contacts in one note, reached on DIFFERENT channels.
    // A whole-note channel scan tags both with whichever channel word appears
    // first, so the second contact is silently attributed to the wrong channel.
    {
      const two = cadence.extractContacts('Messaged recruiter Asha Beirne on LinkedIn; called hiring manager Bob Smith');
      const asha = two.find(c => c.name === 'Asha Beirne');
      const bob = two.find(c => c.name === 'Bob Smith');
      if (two.length === 2 && asha && bob) {
        pass('extractContacts finds both contacts when one note names two people');
      } else {
        fail(`extractContacts two-contact case got ${JSON.stringify(two)}`);
      }
      if (asha?.channel === 'linkedin' && bob?.channel === 'phone') {
        pass('extractContacts derives each contact channel from its own statement, not the whole note');
      } else {
        fail(`per-contact channel wrong: asha=${JSON.stringify(asha?.channel)} bob=${JSON.stringify(bob?.channel)}`);
      }
    }

    // MERGE: one outreach statement naming a person AND their email is ONE
    // contact, not an email-only contact plus a separate name-only duplicate.
    {
      const merged = cadence.extractContacts('contacted Jane Doe at jane.doe@acme.com');
      if (merged.length === 1 && merged[0].name === 'Jane Doe' && merged[0].email === 'jane.doe@acme.com') {
        pass('extractContacts merges a name and email from the same outreach statement');
      } else {
        fail(`extractContacts merge-case got ${JSON.stringify(merged)}`);
      }
    }

    // DEDUP: the same address repeated in a note is one contact, not two.
    {
      const repeated = cadence.extractContacts('emailed jane.doe@acme.com; followed up jane.doe@acme.com');
      if (repeated.length === 1) {
        pass('extractContacts deduplicates a repeated email address');
      } else {
        fail(`extractContacts repeated-email got ${JSON.stringify(repeated)}`);
      }
      // Address case must not defeat the dedup.
      const cased = cadence.extractContacts('emailed Jane.Doe@Acme.com; then jane.doe@acme.com again');
      if (cased.length === 1) {
        pass('extractContacts deduplicates emails case-insensitively');
      } else {
        fail(`extractContacts case-variant email got ${JSON.stringify(cased)}`);
      }
    }

    // The same person named twice across statements stays one contact.
    {
      const dup = cadence.extractContacts('messaged recruiter Ryan Hill; recruiter Ryan Hill replied');
      if (dup.length === 1 && dup[0].name === 'Ryan Hill') {
        pass('extractContacts does not double-count a person named in two statements');
      } else {
        fail(`extractContacts repeated-name got ${JSON.stringify(dup)}`);
      }
    }

    // LATE BRIDGE: a name-only and an email-only record can be recorded
    // separately, then a later statement names BOTH and proves they are one
    // person. Leaving two records behind reports two contacts where the note
    // itself says there is one.
    {
      const bridged = cadence.extractContacts('recruiter Ann Lee; emailed ann.lee@acme.com; contacted Ann Lee at ann.lee@acme.com');
      if (bridged.length === 1 && bridged[0].name === 'Ann Lee' && bridged[0].email === 'ann.lee@acme.com') {
        pass('extractContacts coalesces name-only and email-only records once a later statement bridges them');
      } else {
        fail(`extractContacts late-bridge got ${JSON.stringify(bridged)}`);
      }
    }

    // A hyphenated or apostrophed name is still a name. Dropping it reports
    // "no contact" for a row that names a person, which is the exact silence
    // this parser exists to remove.
    {
      const punct = cadence.extractContacts('reached out to recruiter Mary-Jane O’Brien (LinkedIn)');
      if (punct.length === 1 && punct[0].name === 'Mary-Jane O’Brien') {
        pass('extractContacts handles hyphenated and apostrophed names');
      } else {
        fail(`extractContacts punctuated-name got ${JSON.stringify(punct)}`);
      }
    }

    // An email with no name attached still yields a contact (name null).
    {
      const bare = cadence.extractContacts('sent CV to careers@acme.com');
      if (bare.length === 1 && bare[0].email === 'careers@acme.com' && bare[0].name === null) {
        pass('extractContacts keeps a bare email contact with no name');
      } else {
        fail(`extractContacts bare-email got ${JSON.stringify(bare)}`);
      }
    }

    // The summary printer reads contacts[0].email directly; a name-only contact
    // must not surface as a literal "null" in that column.
    const label = cadence.contactLabel(cadence.extractContacts('messaged recruiter Asha Beirne')[0]);
    if (label === 'Asha Beirne') {
      pass('contactLabel shows the name when the contact has no email');
    } else {
      fail(`contactLabel should fall back to the name, got ${JSON.stringify(label)}`);
    }
  }

  // parseAppliedDate — extracts the real submission date from notes (the
  // tracker `date` column is the evaluation date), case-insensitive.
  if (cadence.parseAppliedDate('Applied 2026-06-09 via Personio; raised part-time') === '2026-06-09') {
    pass('parseAppliedDate extracts "Applied YYYY-MM-DD" from notes');
  } else {
    fail(`parseAppliedDate got ${JSON.stringify(cadence.parseAppliedDate('Applied 2026-06-09 via Personio; raised part-time'))}`);
  }
  if (cadence.parseAppliedDate('APPLIED 2026-06-17 (German CV; jobId=104170)') === '2026-06-17') {
    pass('parseAppliedDate is case-insensitive (APPLIED)');
  } else {
    fail('parseAppliedDate should match uppercase APPLIED');
  }
  // First "Applied" date wins even when a later status date follows.
  if (cadence.parseAppliedDate('Applied 2026-06-09. No response; discarded 2026-06-18.') === '2026-06-09') {
    pass('parseAppliedDate takes the first applied date, not a later status date');
  } else {
    fail('parseAppliedDate should take the first applied date');
  }
  if (cadence.parseAppliedDate('On-archetype fit; no submission yet') === null && cadence.parseAppliedDate('') === null) {
    pass('parseAppliedDate returns null when notes carry no applied date');
  } else {
    fail('parseAppliedDate should return null without an applied date');
  }
  // "reapplied" must not be mistaken for an applied date (word boundary).
  if (cadence.parseAppliedDate('reapplied 2026-06-09 after rejection') === null) {
    pass('parseAppliedDate does not match inside "reapplied"');
  } else {
    fail('parseAppliedDate should not match the date inside "reapplied"');
  }
  // An estimated apply date is written "Applied ~YYYY-MM-DD". Without tolerating
  // the tilde the note is skipped and the cadence silently falls back to the
  // evaluation date — the same wrong-age failure the notes lookup exists to fix.
  if (cadence.parseAppliedDate('Applied ~2026-06-09 (date estimated)') === '2026-06-09') {
    pass('parseAppliedDate tolerates an estimated "Applied ~YYYY-MM-DD" date');
  } else {
    fail(`parseAppliedDate should tolerate "~", got ${JSON.stringify(cadence.parseAppliedDate('Applied ~2026-06-09 (date estimated)'))}`);
  }
  if (cadence.parseAppliedDate('reapplied ~2026-06-09 after rejection') === null) {
    pass('parseAppliedDate still refuses "reapplied" when a tilde is present');
  } else {
    fail('parseAppliedDate must not match inside "reapplied" even with a tilde');
  }
  // #2607 — a note citing ANOTHER row's apply date must not win. Notes routinely
  // reference a sibling requisition's timeline for context, and that citation
  // reads exactly like this row's own date to a positional scan.
  const crossRefNote =
    'STRATEGY DECISION NEEDED: #154 Sr PM M&A is already live in the same ATS '
    + '(applied 2026-08-04) - recommend applying anyway. TIER A flagship CV '
    + 'required. APPLIED 2026-08-06 - submitted directly by Jason.';
  if (cadence.parseAppliedDate(crossRefNote) === '2026-08-06') {
    pass('parseAppliedDate ignores a date cited about another row (#2607)');
  } else {
    fail(`parseAppliedDate cross-reference: got ${JSON.stringify(cadence.parseAppliedDate(crossRefNote))}, want 2026-08-06`);
  }
  // The reference's scope ends at a sentence boundary — otherwise any note that
  // mentions a sibling row would lose its own date.
  if (cadence.parseAppliedDate('Sibling #140 was slow. Applied 2026-08-06.') === '2026-08-06') {
    pass('parseAppliedDate: a sentence boundary ends the row-reference scope');
  } else {
    fail('parseAppliedDate should keep its own date after a sentence break');
  }
  // ...but a SEMICOLON is not a boundary: it joins independent clauses inside
  // one sentence, so the subject carries across it and the date is still the
  // referenced row's.
  const semicolonRef = '#154 is already live; applied 2026-08-04. Not submitted here yet.';
  if (cadence.parseAppliedDate(semicolonRef) === null) {
    pass('parseAppliedDate: a semicolon does NOT end the scope of a reference that has no date yet');
  } else {
    fail(`parseAppliedDate semicolon scope: got ${JSON.stringify(cadence.parseAppliedDate(semicolonRef))}, want null`);
  }
  // ...but once the citation HAS been given its own date, a separator does end
  // it, and what follows is this row's. This is the mixed shape #2610 review
  // called out: the note names a sibling AND records this submission, which is
  // the common case when two roles are live at one employer. Reading the whole
  // note as the sibling's throws away a real measured date.
  //
  // It is also the pair a future simplification would silently re-break — the
  // two cases differ only by whether a date precedes the separator, so they are
  // asserted together on purpose.
  for (const [note, want, why] of [
    ['#154 Sr PM (applied 2026-08-04); applied 2026-06-15', '2026-06-15', 'semicolon, citation already dated'],
    ['#154 Sr PM (applied 2026-08-04) | applied 2026-06-15', '2026-06-15', 'pipe, citation already dated'],
    // No space after the separator. A full stop needs trailing whitespace to
    // avoid firing on "3.5", but `;` and `|` never appear inside numbers, and a
    // hand-typed note writes ";applied" as readily as "; applied".
    ['#154 Sr PM (applied 2026-08-04);applied 2026-06-15', '2026-06-15', 'unspaced semicolon'],
    ['#154 Sr PM (applied 2026-08-04)|applied 2026-06-15', '2026-06-15', 'unspaced pipe'],
    ['#154 is already live;applied 2026-08-04.', null, 'unspaced separator, citation NOT yet dated'],
    ['#154 Sr PM (applied 2026-08-04)', null, 'citation dated, nothing after it'],
  ]) {
    const got = cadence.parseAppliedDate(note);
    if (got === want) pass(`parseAppliedDate: ${why} → ${JSON.stringify(want)}`);
    else fail(`parseAppliedDate ${why}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
  // When EVERY apply-date belongs to another row, the note does not state this
  // row's date. Degrade to the labelled evaluation-date fallback rather than
  // report a real-but-foreign date as measured.
  const onlyForeign = 'Same posting as #140 (applied 2026-07-20). Not yet submitted.';
  if (cadence.parseAppliedDate(onlyForeign) === null) {
    pass('parseAppliedDate returns null when every applied date is a cross-reference');
  } else {
    fail(`parseAppliedDate should not adopt a foreign date, got ${JSON.stringify(cadence.parseAppliedDate(onlyForeign))}`);
  }
  {
    const r = cadence.resolveAppliedDate({ notes: onlyForeign, date: '2026-07-25' });
    if (r.appliedDate === '2026-07-25' && r.appDateSource === 'evaluation-date-fallback') {
      pass('resolveAppliedDate labels a cross-reference-only note as the evaluation-date fallback');
    } else {
      fail(`resolveAppliedDate cross-ref-only: got ${JSON.stringify(r)}`);
    }
  }
  // A `#NNN` carrying a req/job/posting/ref label is THIS row's ATS identifier,
  // not a pointer at another tracker row. Without this scoping the row's own
  // posting id disqualified the row's own apply date — a false positive that
  // costs a real measured date, so the extra rule earns its keep (#2610 review).
  for (const [note, why] of [
    ['Req #1311 - applied 2026-08-06.', 'req'],
    ['Job ID #65136; applied 2026-08-06.', 'job id'],
    ['Posting #4471 — applied 2026-08-06.', 'posting'],
    ['Ref #R2857957 applied 2026-08-06.', 'ref'],
  ]) {
    if (cadence.parseAppliedDate(note) === '2026-08-06') {
      pass(`parseAppliedDate reads a "${why}"-labelled #id as this row's own, not a cross-reference`);
    } else {
      fail(`parseAppliedDate "${why}"-labelled id: got ${JSON.stringify(cadence.parseAppliedDate(note))}, expected 2026-08-06`);
    }
  }
  // ...and the exemption must not blunt the rule it scopes: a BARE #NNN in the
  // same shape is still a cross-reference.
  if (cadence.parseAppliedDate('Sibling #1311 - applied 2026-08-06.') === null) {
    pass('parseAppliedDate still treats a bare #id in the same shape as a cross-reference');
  } else {
    fail('the req-label exemption swallowed a genuine cross-reference');
  }
  // A malformed value must be rejected, not silently truncated to a plausible
  // date. Truncating "2026-06-091" to "2026-06-09" would be reported as a
  // measured application date and quietly shift the whole cadence — worse than
  // the honest evaluation-date fallback, because nothing marks it as a guess.
  const trailingJunk = [
    ['Applied 2026-06-091', 'a trailing digit'],
    ['Applied ~2026-06-091', 'a trailing digit after a tilde'],
    ['Applied 2026-06-09-foo', 'a hyphenated suffix'],
    ['Applied 2026-06-09foo', 'an unseparated word suffix'],
    ['Applied 2026-06-09_v2', 'an underscore suffix'],
    ['Applied 2026-06-09-2026-06-10', 'an ambiguous date range'],
  ];
  for (const [notes, label] of trailingJunk) {
    if (cadence.parseAppliedDate(notes) === null) {
      pass(`parseAppliedDate rejects ${label} instead of truncating (${notes})`);
    } else {
      fail(`parseAppliedDate should reject ${label}, got ${JSON.stringify(cadence.parseAppliedDate(notes))} from ${JSON.stringify(notes)}`);
    }
  }
  // A leading digit is the mirror-image malformation and must fail the same way.
  if (cadence.parseAppliedDate('Applied 12026-06-09') === null) {
    pass('parseAppliedDate rejects a leading extra digit');
  } else {
    fail(`parseAppliedDate should reject "Applied 12026-06-09", got ${JSON.stringify(cadence.parseAppliedDate('Applied 12026-06-09'))}`);
  }
  // Rejecting a malformed candidate must not swallow a valid one later in the
  // note — the scan has to continue past the bad match, not stop at it.
  if (cadence.parseAppliedDate('Applied 2026-06-091 (typo); Applied 2026-06-17 for real') === '2026-06-17') {
    pass('parseAppliedDate skips a malformed date and takes the next valid one');
  } else {
    fail(`parseAppliedDate should skip the malformed date, got ${JSON.stringify(cadence.parseAppliedDate('Applied 2026-06-091 (typo); Applied 2026-06-17 for real'))}`);
  }
  // A date can match the token shape and still not exist. These must not be
  // returned as MEASURED application dates: parseDate() rolls them over
  // (2026-06-31 -> 2026-07-01), so an impossible date silently becomes a real
  // but wrong one and shifts the cadence by days. The honest
  // evaluation-date fallback is strictly better than a fabricated date.
  const impossibleDates = [
    ['Applied 2026-06-31', 'a 31st in a 30-day month'],
    ['Applied 2026-02-30', 'a 30th in February'],
    ['Applied 2026-02-29', 'a 29th of February in a non-leap year'],
    ['Applied 2026-13-01', 'a 13th month'],
    ['Applied 2026-00-10', 'a zero month'],
    ['Applied 2026-06-00', 'a zero day'],
  ];
  const VALIDATE = { requireValidCalendarDate: true };
  for (const [notes, label] of impossibleDates) {
    if (cadence.parseAppliedDate(notes, VALIDATE) === null) {
      pass(`parseAppliedDate rejects ${label} when calendar validation is requested (${notes})`);
    } else {
      fail(`parseAppliedDate should reject ${label}, got ${JSON.stringify(cadence.parseAppliedDate(notes, VALIDATE))} from ${JSON.stringify(notes)}`);
    }
  }
  // Validation is OPT-IN. followup-seed.ts depends on receiving the raw
  // candidate so it can throw INVALID_DATE and make the user fix the typo;
  // filtering unconditionally would turn that loud, fixable error into a
  // silent wrong answer.
  if (cadence.parseAppliedDate('Applied 2026-06-31') === '2026-06-31') {
    pass('parseAppliedDate returns the raw candidate by default so callers can reject it loudly');
  } else {
    fail(`parseAppliedDate default mode must not swallow an impossible date, got ${JSON.stringify(cadence.parseAppliedDate('Applied 2026-06-31'))}`);
  }
  // A real leap day must still be accepted — the validity check must not
  // over-reject.
  if (cadence.parseAppliedDate('Applied 2024-02-29', VALIDATE) === '2024-02-29') {
    pass('parseAppliedDate accepts a real leap day under validation');
  } else {
    fail(`parseAppliedDate should accept 2024-02-29, got ${JSON.stringify(cadence.parseAppliedDate('Applied 2024-02-29', VALIDATE))}`);
  }
  // The continued-scan contract applies to calendar-invalid candidates too.
  if (cadence.parseAppliedDate('Applied 2026-06-31; corrected: Applied 2026-06-30', VALIDATE) === '2026-06-30') {
    pass('parseAppliedDate skips an impossible date and takes the next valid one');
  } else {
    fail(`parseAppliedDate should skip the impossible date, got ${JSON.stringify(cadence.parseAppliedDate('Applied 2026-06-31; corrected: Applied 2026-06-30', VALIDATE))}`);
  }
  // isRealCalendarDate is exported so callers share one definition of validity.
  if (cadence.isRealCalendarDate('2024-02-29') && !cadence.isRealCalendarDate('2026-02-29') && !cadence.isRealCalendarDate('nope')) {
    pass('isRealCalendarDate distinguishes a real leap day from an impossible one');
  } else {
    fail('isRealCalendarDate mis-classifies a calendar date');
  }
  // Date.UTC() maps years 0-99 onto 1900-1999, so a literal ISO year below
  // 0100 would be validated against the wrong year entirely.
  if (cadence.isRealCalendarDate('0096-02-29') && !cadence.isRealCalendarDate('0097-02-29')) {
    pass('isRealCalendarDate preserves a literal ISO year below 0100');
  } else {
    fail(`isRealCalendarDate mishandles a sub-0100 year: 0096-02-29=${cadence.isRealCalendarDate('0096-02-29')} 0097-02-29=${cadence.isRealCalendarDate('0097-02-29')}`);
  }
  // And the source must degrade to the fallback, not report a fabricated date.
  {
    const r = cadence.resolveAppliedDate({ date: '2026-06-01', notes: 'Applied 2026-06-31' });
    if (r.appliedDate === '2026-06-01' && r.appDateSource === 'evaluation-date-fallback') {
      pass('resolveAppliedDate falls back when the notes date is not a real calendar date');
    } else {
      fail(`resolveAppliedDate impossible-date case got ${JSON.stringify(r)}`);
    }
  }
  if (cadence.parseAppliedDate('Reapplied 2026-06-09; applied 2026-06-17') === '2026-06-17') {
    pass('parseAppliedDate skips a "reapplied" match and takes the next valid one');
  } else {
    fail(`parseAppliedDate should skip "reapplied" and continue, got ${JSON.stringify(cadence.parseAppliedDate('Reapplied 2026-06-09; applied 2026-06-17'))}`);
  }
  // Two valid dates: the first still wins (already covered for a status date;
  // this pins it for two literal "applied" mentions).
  if (cadence.parseAppliedDate('Applied 2026-06-09, then applied 2026-07-01 to a second req') === '2026-06-09') {
    pass('parseAppliedDate keeps the first of two "applied" dates');
  } else {
    fail(`parseAppliedDate should keep the first applied date, got ${JSON.stringify(cadence.parseAppliedDate('Applied 2026-06-09, then applied 2026-07-01 to a second req'))}`);
  }
  // Reverse ordering: a later malformed candidate must not disturb the earlier
  // valid match the scan already found.
  if (cadence.parseAppliedDate('Applied 2026-06-09; Applied 2026-06-171 (typo)') === '2026-06-09') {
    pass('parseAppliedDate keeps a valid first date despite a later malformed one');
  } else {
    fail(`parseAppliedDate should keep the valid first date, got ${JSON.stringify(cadence.parseAppliedDate('Applied 2026-06-09; Applied 2026-06-171 (typo)'))}`);
  }
  // Boundary characters that legitimately terminate a date must keep matching —
  // a boundary guard that also rejects these would break real tracker notes.
  const validTerminators = [
    ['Applied 2026-06-09', 'end of string'],
    ['Applied 2026-06-09.', 'a period'],
    ['Applied 2026-06-09; noted', 'a semicolon'],
    ['Applied 2026-06-09)', 'a closing paren'],
    ['Applied 2026-06-09\nvia Personio', 'a newline'],
  ];
  for (const [notes, label] of validTerminators) {
    if (cadence.parseAppliedDate(notes) === '2026-06-09') {
      pass(`parseAppliedDate still matches a date terminated by ${label}`);
    } else {
      fail(`parseAppliedDate should match with ${label}, got ${JSON.stringify(cadence.parseAppliedDate(notes))} from ${JSON.stringify(notes)}`);
    }
  }
  // Nullish notes must not throw (the tracker's Notes cell can be absent).
  if (cadence.parseAppliedDate(null) === null && cadence.parseAppliedDate(undefined) === null) {
    pass('parseAppliedDate returns null for nullish notes');
  } else {
    fail('parseAppliedDate should return null for null/undefined notes');
  }

  // resolveAppliedDate — reports WHICH date the cadence is measured from, so a
  // consumer can tell a real application date from the evaluation-date proxy.
  // Without it a fallback age is indistinguishable from a measured one.
  {
    const measured = cadence.resolveAppliedDate({ date: '2026-06-01', notes: 'Applied 2026-06-09 via Personio' });
    if (measured.appliedDate === '2026-06-09' && measured.appDateSource === 'notes') {
      pass('resolveAppliedDate reports source "notes" when the apply date is recorded');
    } else {
      fail(`resolveAppliedDate notes-case got ${JSON.stringify(measured)}`);
    }

    const inferred = cadence.resolveAppliedDate({ date: '2026-06-01', notes: 'On-archetype fit; no submission yet' });
    if (inferred.appliedDate === '2026-06-01' && inferred.appDateSource === 'evaluation-date-fallback') {
      pass('resolveAppliedDate flags the evaluation-date proxy as a fallback, not a measured date');
    } else {
      fail(`resolveAppliedDate fallback-case got ${JSON.stringify(inferred)}`);
    }

    const estimated = cadence.resolveAppliedDate({ date: '2026-06-01', notes: 'Applied ~2026-06-09' });
    if (estimated.appliedDate === '2026-06-09' && estimated.appDateSource === 'notes') {
      pass('resolveAppliedDate treats an estimated "~" apply date as a recorded date, not a fallback');
    } else {
      fail(`resolveAppliedDate estimated-case got ${JSON.stringify(estimated)}`);
    }

    // A malformed note must degrade to the honest fallback, not to a truncated
    // date wearing the "notes" provenance label.
    const malformed = cadence.resolveAppliedDate({ date: '2026-06-01', notes: 'Applied 2026-06-091 (typo)' });
    if (malformed.appliedDate === '2026-06-01' && malformed.appDateSource === 'evaluation-date-fallback') {
      pass('resolveAppliedDate falls back rather than trusting a truncated apply date');
    } else {
      fail(`resolveAppliedDate malformed-case got ${JSON.stringify(malformed)}`);
    }
  }

  // analyze() output contract: every emitted entry must carry appDateSource, and
  // the value must match how the date was actually obtained. The unit tests above
  // only cover the helper — this pins the field on the JSON consumers read, which
  // is where a silently-inferred age would actually do damage.
  {
    const e2eTmp = realpathSync(mkdtempSync(join(tmpdir(), 'co-cadence-e2e-')));
    try {
      const e2eTracker = join(e2eTmp, 'applications.md');
      writeFileSync(e2eTracker, [
        '# Applications Tracker',
        '',
        '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
        '|---|------|---------|------|-------|--------|-----|--------|-------|',
        '| 901 | 2026-06-01 | ExactCo | Head of AI | 4.5/5 | Applied | ✅ | [901](reports/901-exactco-2026-06-01.md) | Applied 2026-06-09 via Personio |',
        '| 902 | 2026-06-02 | EstimateCo | Head of AI | 4.4/5 | Applied | ✅ | [902](reports/902-estimateco-2026-06-02.md) | Applied ~2026-06-10 (date estimated) |',
        '| 903 | 2026-06-03 | FallbackCo | Head of AI | 4.3/5 | Applied | ✅ | [903](reports/903-fallbackco-2026-06-03.md) | On-archetype fit; no apply date recorded |',
        '| 904 | 2026-06-04 | TypoCo | Head of AI | 4.2/5 | Applied | ✅ | [904](reports/904-typoco-2026-06-04.md) | Applied 2026-06-091 typo in the tracker |',
        '',
      ].join('\n'), 'utf-8');
      seedTrackerDb({ tracker: e2eTracker, db: join(e2eTmp, 'scope-test') });

      const e2eOut = execFileSync(NODE, [join(ROOT, 'src/followup/cadence.ts')], {
        cwd: ROOT,
        encoding: 'utf-8',
        timeout: PROCESS_TIMEOUT_MS,
        env: { ...process.env, SCOPE_PROFILE: '', SCOPE_TRACKER: e2eTracker, SCOPE_DB: join(e2eTmp, 'scope-test'), SCOPE_TRACKER_DB: join(e2eTmp, 'scope-test') },
      });
      const e2e = JSON.parse(e2eOut.trim());
      const byNum = new Map((e2e.entries || []).map(entry => [entry.num, entry]));

      const e2eCases = [
        [901, '2026-06-09', 'notes', 'an exact "Applied YYYY-MM-DD" note'],
        [902, '2026-06-10', 'notes', 'an estimated "Applied ~YYYY-MM-DD" note'],
        [903, '2026-06-03', 'evaluation-date-fallback', 'notes with no apply date'],
        [904, '2026-06-04', 'evaluation-date-fallback', 'a malformed apply date in the notes'],
      ];
      for (const [num, expectedDate, expectedSource, label] of e2eCases) {
        const entry = byNum.get(num);
        if (entry && entry.appliedDate === expectedDate && entry.appDateSource === expectedSource) {
          pass(`analyze() emits appDateSource "${expectedSource}" for ${label}`);
        } else {
          fail(`analyze() entry #${num} (${label}) got ${JSON.stringify(entry && { appliedDate: entry.appliedDate, appDateSource: entry.appDateSource })}`);
        }
      }

      const missingSource = (e2e.entries || []).filter(entry => !['notes', 'evaluation-date-fallback'].includes(entry.appDateSource));
      if ((e2e.entries || []).length === 4 && missingSource.length === 0) {
        pass('analyze() stamps every emitted entry with a known appDateSource');
      } else {
        fail(`analyze() emitted ${(e2e.entries || []).length} entries, ${missingSource.length} without a known appDateSource`);
      }
    } catch (e2eErr) {
      fail(`analyze() appDateSource end-to-end check crashed: ${e2eErr.message}`);
    } finally {
      rmSync(e2eTmp, { recursive: true, force: true });
    }
  }

  // Status normalization (strips bold + trailing date, lowercases, maps aliases)
  if (cadence.normalizeStatus('**Applied** 2026-05-01') === 'applied') {
    pass('normalizeStatus strips bold + trailing date and lowercases');
  } else {
    fail(`normalizeStatus produced ${cadence.normalizeStatus('**Applied** 2026-05-01')}`);
  }

  const cadenceTmp = mkdtempSync(join(tmpdir(), 'co-cadence-'));
  const profilePath = join(cadenceTmp, 'profile.yml');
  writeFileSync(profilePath, [
    'followup_cadence:',
    '  applied_first_days: 11',
    '  applied_subsequent_days: 5',
    '  applied_max_followups: 4',
    '  responded_initial_days: 2',
    '  responded_subsequent_days: 6',
    '  interview_thankyou_days: 3',
  ].join('\n'));

  const profileCadence = cadence.resolveCadenceConfig({ profilePath });
  if (
    profileCadence.applied_first === 11 &&
    profileCadence.applied_subsequent === 5 &&
    profileCadence.applied_max_followups === 4 &&
    profileCadence.responded_initial === 2 &&
    profileCadence.responded_subsequent === 6 &&
    profileCadence.interview_thankyou === 3
  ) {
    pass('follow-up cadence reads profile.yml overrides');
  } else {
    fail(`profile cadence override failed: ${JSON.stringify(profileCadence)}`);
  }

  const cliCadence = cadence.resolveCadenceConfig({ profilePath, appliedDays: 9 });
  if (cliCadence.applied_first === 9 && cliCadence.applied_subsequent === 5) {
    pass('follow-up cadence CLI override wins over profile applied_first');
  } else {
    fail(`CLI cadence override failed: ${JSON.stringify(cliCadence)}`);
  }

  const malformedProfile = join(cadenceTmp, 'malformed.yml');
  writeFileSync(malformedProfile, 'followup_cadence: [');
  const fallbackCadence = cadence.resolveCadenceConfig({ profilePath: malformedProfile });
  if (fallbackCadence.applied_first === cadence.DEFAULT_CADENCE.applied_first) {
    pass('follow-up cadence ignores malformed optional profile config');
  } else {
    fail(`malformed profile did not fall back to defaults: ${JSON.stringify(fallbackCadence)}`);
  }

  rmSync(cadenceTmp, { recursive: true, force: true });

  // Urgency decision tree (CADENCE defaults: applied_first=7, max_followups=2,
  // responded_initial=1, responded_subsequent=3, interview_thankyou=1).
  // For responded/interview a logged follow-up CLEARS overdue and the clock
  // restarts from the last touch (modes/followup.md cadence table).
  const urgencyCases = [
    [['applied', 7, null, 0], 'overdue', 'applied past applied_first → overdue'],
    [['applied', 3, null, 0], 'waiting', 'applied within window → waiting'],
    [['applied', 30, null, 2], 'cold', 'applied at max follow-ups → cold'],
    [['responded', 0, null, 0], 'urgent', 'responded before responded_initial → urgent'],
    [['interview', 1, null, 0], 'overdue', 'interview past thank-you window → overdue'],
    [['responded', 5, 1, 1], 'waiting', 'responded: logged follow-up clears overdue'],
    [['responded', 5, 3, 1], 'overdue', 'responded: re-overdue responded_subsequent days after last touch'],
    [['interview', 5, 0, 1], 'waiting', 'interview: logged thank-you clears overdue'],
    [['interview', 9, 4, 1], 'overdue', 'interview: re-overdue after the subsequent cadence lapses'],
  ];
  for (const [args, expected, label] of urgencyCases) {
    const got = cadence.computeUrgency(...args);
    if (got === expected) pass(`computeUrgency: ${label}`);
    else fail(`computeUrgency ${label}: expected ${expected}, got ${got}`);
  }

  // Next follow-up date scheduling
  const nextCases = [
    [['applied', '2026-05-01', null, 0], '2026-05-08', 'first applied follow-up = appDate + applied_first'],
    [['applied', '2026-05-01', null, 2], null, 'cold (max follow-ups) → null'],
    [['interview', '2026-05-01', null, 0], '2026-05-02', 'interview = appDate + interview_thankyou'],
    [['interview', '2026-05-01', '2026-05-02', 1], '2026-05-05', 'interview after thank-you = lastFollowup + responded_subsequent'],
  ];
  for (const [args, expected, label] of nextCases) {
    const got = cadence.computeNextFollowupDate(...args);
    if (got === expected) pass(`computeNextFollowupDate: ${label}`);
    else fail(`computeNextFollowupDate ${label}: expected ${expected}, got ${got}`);
  }

  // Impossible calendar dates: regex-valid strings that yield an Invalid Date
  // (TRUTHY!) used to crash addDays().toISOString() and kill the whole analysis
  // over one bad row — parseDate must reject them and the scheduler must degrade.
  if (cadence.parseDate('2026-13-45') === null && cadence.parseDate('2026-02-31') === null) {
    pass('parseDate rejects impossible calendar dates (2026-13-45, 2026-02-31)');
  } else {
    fail('parseDate should reject impossible calendar dates');
  }
  let impossibleCrashed = false;
  let impossibleResult;
  try {
    impossibleResult = cadence.computeNextFollowupDate('applied', '2026-05-01', '2026-13-45', 1);
  } catch {
    impossibleCrashed = true;
  }
  if (!impossibleCrashed && impossibleResult === null) {
    pass('computeNextFollowupDate degrades to null on an impossible logged date (no crash)');
  } else {
    fail(`computeNextFollowupDate on impossible date: crashed=${impossibleCrashed}, result=${JSON.stringify(impossibleResult)}`);
  }

  // parseFollowupsContent — the log is a table; the bullet lines early web builds wrote are no longer entries (Task #840).
  const mixedLog = [
    '# Follow-ups',
    '',
    '| num | appNum | date | company | role | channel | contact | notes |',
    '|---|---|---|---|---|---|---|---|',
    '| 1 | 42 | 2026-06-20 | Acme | Platform Lead | Email | jane@acme.com | Pinged recruiter |',
    '- 2026-07-02 · #68 Intelix.AI (client TBD -- Global FS) — Followed up',
    '- 2026-07-01 · #42 Acme',
    'random prose line, also skipped',
  ].join('\n');
  const parsedLog = cadence.parseFollowupsContent(mixedLog);
  if (parsedLog.length === 1) {
    pass('parseFollowupsContent reads table rows only: legacy bullets and prose are not entries');
  } else {
    fail(`parseFollowupsContent expected 1 entry, got ${parsedLog.length}: ${JSON.stringify(parsedLog)}`);
  }
  const tableRow = parsedLog.find(f => f.num === 1);
  if (tableRow && tableRow.appNum === 42 && tableRow.channel === 'Email' && tableRow.contact === 'jane@acme.com') {
    pass('parseFollowupsContent keeps full fidelity for table rows');
  } else {
    fail(`table row parsed wrong: ${JSON.stringify(tableRow)}`);
  }

  // Next-date overrides (pins): `- next #N YYYY-MM-DD (set YYYY-MM-DD)` lines
  // pin an app's next follow-up date until a follow-up logged after the pin
  // resumes the cadence. Last pin per app wins; impossible dates are ignored.
  const pinContent = [
    '| 1 | 42 | 2026-06-20 | Acme | Lead | Email |  | ping |',
    '- next #42 2026-07-10 (set 2026-07-01)',
    '- next #7 2026-07-04',
    '- next #42 2026-07-12 (set 2026-07-02)',
    '- next #9 2026-13-45 (set 2026-07-01)',
  ].join('\n');
  const pins = cadence.parseNextOverrides(pinContent);
  const pin42 = pins.get(42);
  if (pin42 && pin42.date === '2026-07-12' && pin42.setDate === '2026-07-02') {
    pass('parseNextOverrides: last pin per application wins');
  } else {
    fail(`pin #42 parsed wrong: ${JSON.stringify(pin42)}`);
  }
  const pin7 = pins.get(7);
  if (pin7 && pin7.date === '2026-07-04' && pin7.setDate === '2026-07-04' && !pins.has(9)) {
    pass('parseNextOverrides: missing set-date defaults to pin date; impossible dates ignored');
  } else {
    fail(`pin defaults/impossible handling wrong: ${JSON.stringify([pin7, pins.has(9)])}`);
  }
  if (cadence.parseFollowupsContent(pinContent).length === 1) {
    pass('pin lines are NOT counted as follow-ups');
  } else {
    fail('pin lines leaked into parseFollowupsContent');
  }
  const pinCases = [
    [[pin42, null], '2026-07-12', 'active with no follow-ups logged'],
    [[pin42, '2026-07-01'], '2026-07-12', 'active when the last touch predates the pin'],
    [[pin42, '2026-07-02'], '2026-07-12', 'same-day tie favors the pin (log-then-pin flow)'],
    [[pin42, '2026-07-03'], null, 'a follow-up logged after the pin resumes the cadence'],
    [[undefined, '2026-07-03'], null, 'no pin → null'],
  ];
  for (const [args, expected, label] of pinCases) {
    const got = cadence.resolveNextOverride(...args);
    if (got === expected) pass(`resolveNextOverride: ${label}`);
    else fail(`resolveNextOverride ${label}: expected ${expected}, got ${got}`);
  }

  // A pin may carry a trailing `— note` explaining why the date moved. Hand
  // written pins nearly always do. Anchoring the pattern right after `(set …)`
  // made those pins silently unparseable, which is the dangerous direction:
  // the deferral disappears and the row reports overdue again.
  // All three dash characters the pattern accepts are covered: em dash (what
  // this project's own docs and logs use), ASCII hyphen (what a plain-text
  // editor produces), and en dash (what macOS substitution silently turns a
  // hyphen into). The en-dash case is the one most likely to appear without
  // the author intending it, so an untested branch there is the easiest
  // regression to ship.
  const annotatedPins = cadence.parseNextOverrides([
    '- next #50 2026-08-11 (set 2026-08-04) — messaged 2026-08-04, give it a week',
    '- next #51 2026-08-11 (set 2026-08-04) - ascii hyphen note',
    '- next #52 2026-08-11 — note with no set-date',
    '- next #53 2026-08-11 (set 2026-08-04) – en-dash note',
  ].join('\n'));
  if (annotatedPins.get(50)?.date === '2026-08-11' && annotatedPins.get(50)?.setDate === '2026-08-04') {
    pass('parseNextOverrides: em-dash annotated pin still parses');
  } else {
    fail(`annotated pin dropped: ${JSON.stringify(annotatedPins.get(50))}`);
  }
  if (annotatedPins.get(51)?.date === '2026-08-11' && annotatedPins.get(52)?.setDate === '2026-08-11') {
    pass('parseNextOverrides: hyphen notes and annotated set-less pins parse');
  } else {
    fail(`annotated pin variants wrong: ${JSON.stringify([annotatedPins.get(51), annotatedPins.get(52)])}`);
  }
  if (annotatedPins.get(53)?.date === '2026-08-11' && annotatedPins.get(53)?.setDate === '2026-08-04') {
    pass('parseNextOverrides: en-dash annotated pin parses');
  } else {
    fail(`en-dash annotated pin dropped: ${JSON.stringify(annotatedPins.get(53))}`);
  }

  // Retire directives: `- cleared #N YYYY-MM-DD — reason` drops one
  // application out of the cadence without closing the application.
  const clearedContent = [
    '| 1 | 60 | 2026-07-20 | Acme | Lead | Email |  | ping |',
    '- cleared #60 2026-08-04 — no contact on file',
    '- cleared #61 2026-08-01',
    '- cleared #61 2026-08-04 — last directive wins',
    '- cleared #62 2026-13-45 — impossible date',
  ].join('\n');
  const clearedMap = cadence.parseClearedDirectives(clearedContent);
  if (clearedMap.get(60)?.setDate === '2026-08-04' && clearedMap.get(61)?.setDate === '2026-08-04' && !clearedMap.has(62)) {
    pass('parseClearedDirectives: last directive wins; impossible dates ignored');
  } else {
    fail(`cleared parsed wrong: ${JSON.stringify([...clearedMap])}`);
  }
  if (cadence.parseFollowupsContent(clearedContent).length === 1) {
    pass('cleared lines are NOT counted as follow-ups');
  } else {
    fail('cleared lines leaked into parseFollowupsContent');
  }
  const cleared60 = clearedMap.get(60);
  const retireCases = [
    [[cleared60, null], true, 'retired with no follow-ups logged'],
    [[cleared60, '2026-08-01'], true, 'stays retired when the last touch predates it'],
    [[cleared60, '2026-08-04'], true, 'same-day tie favors the retirement'],
    [[cleared60, '2026-08-05'], false, 'a follow-up logged after it revives the cadence'],
    [[undefined, '2026-08-05'], false, 'no directive → not retired'],
  ];
  for (const [args, expected, label] of retireCases) {
    const got = cadence.isRetired(...args);
    if (got === expected) pass(`isRetired: ${label}`);
    else fail(`isRetired ${label}: expected ${expected}, got ${got}`);
  }

  // End to end: a retired row leaves `entries` and stops counting as
  // actionable, but is still counted so the retirement stays visible.
  const retireTracker = [
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
    '|---|---|---|---|---|---|---|---|---|',
    '| 70 | 2026-06-01 | Acme | Lead | 4.0/5 | Applied | ✅ | [70](reports/70.md) | Applied 2026-06-01 |',
    '| 71 | 2026-06-01 | Beta | Lead | 4.0/5 | Applied | ✅ | [71](reports/71.md) | Applied 2026-06-01 |',
  ].join('\n');
  const before = cadence.analyzeFromContent(retireTracker, '');
  const after = cadence.analyzeFromContent(retireTracker, '- cleared #70 2026-08-04 — no channel');
  if (before.metadata.actionable === 2 && after.metadata.actionable === 1 &&
      after.metadata.retired === 1 && !after.entries.some(e => e.num === 70)) {
    pass('analyzeFromContent: retired application leaves entries and actionable count');
  } else {
    fail(`retire integration wrong: ${JSON.stringify([before.metadata, after.metadata])}`);
  }
} catch (e) {
  fail(`follow-up cadence module crashed: ${e.message}`);
}

// ── 14b. ADD-ENTRY (SCOPE add) ────────────────────────────────

console.log('\n14b. add-entry.mjs (dedup + insertion)');

try {
  const addMod = await import(pathToFileURL(join(ROOT, 'src/applications/add-entry.mjs')).href);
  const { normalizeKey, locateSection, cvHasEntry, insertIntoCvSection, articleDigestHasEntry, applyAdd } = addMod;

  if (normalizeKey('Fraud-Shield!') === 'fraudshield') pass('normalizeKey strips punctuation/case');
  else fail(`normalizeKey => ${normalizeKey('Fraud-Shield!')}`);

  const sampleCv = [
    '# CV -- Test',
    '',
    '## Work Experience',
    '',
    '### Acme -- Remote',
    '',
    '**Engineer**',
    '2020-2022',
    '',
    '- Did things',
    '',
    '## Projects',
    '',
    '- **Existing** (OSS) -- already here',
    '',
    '## Education',
    '',
    '- BS CS',
    '',
  ].join('\n');

  // locateSection isolates the right block
  const loc = locateSection(sampleCv, 'Projects');
  if (loc && loc.body.includes('Existing') && !loc.body.includes('BS CS')) pass('locateSection isolates the Projects block');
  else fail(`locateSection => ${JSON.stringify(loc && loc.body)}`);

  // insertion appends within section and preserves later sections
  const inserted = insertIntoCvSection(sampleCv, 'Projects', '- **FraudShield** (OSS) -- fraud detection');
  if (inserted.includes('- **Existing**') && inserted.includes('- **FraudShield**') &&
      inserted.indexOf('FraudShield') < inserted.indexOf('## Education') &&
      inserted.includes('## Education')) {
    pass('insertIntoCvSection appends under Projects and keeps Education intact');
  } else {
    fail('insertIntoCvSection placement wrong');
  }

  // missing section is created at EOF
  const withPubs = insertIntoCvSection(sampleCv, 'Publications', '- **A Paper** (2026) -- venue');
  if (withPubs.includes('## Publications') && withPubs.includes('- **A Paper**')) pass('insertIntoCvSection creates a missing section');
  else fail('insertIntoCvSection did not create missing section');

  // dedup detection is punctuation/case-insensitive
  if (cvHasEntry(sampleCv, 'Projects', 'existing') && !cvHasEntry(sampleCv, 'Projects', 'FraudShield')) {
    pass('cvHasEntry detects an existing entry and misses a new one');
  } else {
    fail('cvHasEntry dedup logic wrong');
  }

  // applyAdd: fresh add to cv + article-digest (article-digest absent → created)
  const added = applyAdd(
    {
      cv: { section: 'Projects', dedupKey: 'FraudShield', entry: '- **FraudShield** (OSS) -- fraud detection' },
      articleDigest: { dedupKey: 'FraudShield', entry: '## FraudShield -- Detection\n\n**Hero metrics:** 99.7%' },
    },
    { cvText: sampleCv, articleText: null },
  );
  if (added.result.cv.status === 'added' && added.result.articleDigest.status === 'created' &&
      added.cv.includes('FraudShield') && added.articleDigest.includes('## FraudShield')) {
    pass('applyAdd adds a new CV entry and creates article-digest.md when absent');
  } else {
    fail(`applyAdd fresh-add => ${JSON.stringify(added.result)}`);
  }

  // applyAdd: idempotent — same payload against updated files is a no-op
  const again = applyAdd(
    {
      cv: { section: 'Projects', dedupKey: 'FraudShield', entry: '- **FraudShield** (OSS) -- fraud detection' },
      articleDigest: { dedupKey: 'FraudShield', entry: '## FraudShield -- Detection\n\n**Hero metrics:** 99.7%' },
    },
    { cvText: added.cv, articleText: added.articleDigest },
  );
  if (again.result.cv.status === 'duplicate' && again.result.articleDigest.status === 'duplicate') {
    pass('applyAdd is idempotent (duplicate/duplicate on re-run)');
  } else {
    fail(`applyAdd re-run => ${JSON.stringify(again.result)}`);
  }

  if (articleDigestHasEntry(added.articleDigest, 'fraud shield')) pass('articleDigestHasEntry matches normalized heading');
  else fail('articleDigestHasEntry failed to match');

  // guardrails: cv add against a missing cv.md throws; empty payload throws
  let threwNoCv = false;
  try { applyAdd({ cv: { section: 'Projects', dedupKey: 'X', entry: '- x' } }, { cvText: null }); } catch { threwNoCv = true; }
  if (threwNoCv) pass('applyAdd refuses to add to a missing cv.md');
  else fail('applyAdd should throw when cv.md is absent');

  let threwEmpty = false;
  try { applyAdd({}, { cvText: sampleCv }); } catch { threwEmpty = true; }
  if (threwEmpty) pass('applyAdd rejects an empty payload');
  else fail('applyAdd should reject an empty payload');

  // dedupKey is required — idempotency depends on it, so a missing one fails fast.
  let threwNoKey = false;
  try { applyAdd({ cv: { section: 'Projects', entry: '- **X** -- y' } }, { cvText: sampleCv }); } catch { threwNoKey = true; }
  if (threwNoKey) pass('applyAdd requires a dedupKey for a cv target');
  else fail('applyAdd should throw when cv.dedupKey is missing');

  // Short-key dedup must NOT collide with unrelated substrings (e.g. "ai" in a
  // bullet that mentions "email"). Regression for the identifier-based matcher.
  const cvWithEmail = '# CV\n\n## Projects\n\n- **Mailer** (OSS) -- sends email digests\n';
  if (!cvHasEntry(cvWithEmail, 'Projects', 'AI')) pass('cvHasEntry does not false-match a short key against unrelated text');
  else fail('cvHasEntry should not match "AI" against "email"');
  if (cvHasEntry(cvWithEmail, 'Projects', 'Mailer')) pass('cvHasEntry still matches the real bold identifier');
  else fail('cvHasEntry should match the bold entry name');

  // Same collision guard for article-digest headings (name before the dash).
  const adWithMailer = '# Article Digest\n\n---\n\n## Mailer -- Email digests\n\n**Hero metrics:** x\n';
  if (!articleDigestHasEntry(adWithMailer, 'AI')) pass('articleDigestHasEntry does not false-match a short key against a heading');
  else fail('articleDigestHasEntry should not match "AI" against the "Mailer -- Email digests" heading');
  if (articleDigestHasEntry(adWithMailer, 'Mailer')) pass('articleDigestHasEntry matches the real heading name');
  else fail('articleDigestHasEntry should match the heading name before the dash');

  // CLI wiring: --dry-run reports without writing; a real run writes and is then
  // idempotent. Exercised against isolated fixture files via env overrides.
  const cliTmp = mkdtempSync(join(tmpdir(), 'scope-add-cli-'));
  try {
    const cvPath = join(cliTmp, 'cv.md');
    const adPath = join(cliTmp, 'article-digest.md');
    writeFileSync(cvPath, '# CV\n\n## Projects\n\n- **Existing** (OSS) -- here\n');
    const payloadPath = join(cliTmp, 'payload-with-dash.json');
    const cliPayload = {
      cv: { section: 'Projects', dedupKey: 'CliProj', entry: '- **CliProj** (OSS) -- desc' },
      articleDigest: { dedupKey: 'CliProj', entry: '## CliProj -- Tagline\n\n**Hero metrics:** x' },
    };
    writeFileSync(payloadPath, JSON.stringify(cliPayload));
    const env = { ...process.env, SCOPE_CV: cvPath, SCOPE_ARTICLE_DIGEST: adPath };

    const helpOut = spawnSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), '--help'], { env, encoding: 'utf-8' });
    const hOut = spawnSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), '-h'], { env, encoding: 'utf-8' });
    if (helpOut.status === 0 && hOut.status === 0 &&
        helpOut.stdout.includes('Usage:') && helpOut.stdout.includes('--stdin') &&
        hOut.stdout === helpOut.stdout) {
      pass('add-entry CLI --help/-h print usage and exit 0');
    } else {
      fail(`add-entry CLI help handling => ${JSON.stringify({ help: { status: helpOut.status, stdout: helpOut.stdout, stderr: helpOut.stderr }, h: { status: hOut.status, stdout: hOut.stdout, stderr: hOut.stderr } })}`);
    }

    const missingPayloadPath = join(cliTmp, 'missing-payload.json');
    const badFlag = spawnSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), missingPayloadPath, '--sumary'], { env, encoding: 'utf-8' });
    if (badFlag.status === 1 && badFlag.stderr.includes('--sumary') && badFlag.stderr.includes('Usage:') &&
        !badFlag.stderr.includes('could not parse payload') &&
        !readFileSync(cvPath, 'utf-8').includes('CliProj') && !existsSync(adPath)) {
      pass('add-entry CLI rejects an unrecognized flag before reading or writing payload data');
    } else {
      fail(`add-entry CLI unknown flag handling => ${JSON.stringify({ status: badFlag.status, stdout: badFlag.stdout, stderr: badFlag.stderr })}`);
    }

    const stdinDryRun = spawnSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), '--stdin', '--dry-run'], {
      env,
      encoding: 'utf-8',
      input: JSON.stringify(cliPayload),
    });
    if (stdinDryRun.status === 0 && JSON.parse(stdinDryRun.stdout).dryRun === true &&
        !readFileSync(cvPath, 'utf-8').includes('CliProj') && !existsSync(adPath)) {
      pass('add-entry CLI keeps --stdin and --dry-run working together');
    } else {
      fail(`add-entry CLI --stdin --dry-run => ${JSON.stringify({ status: stdinDryRun.status, stdout: stdinDryRun.stdout, stderr: stdinDryRun.stderr })}`);
    }

    execFileSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), payloadPath, '--dry-run'], { env, encoding: 'utf-8' });
    if (!readFileSync(cvPath, 'utf-8').includes('CliProj') && !existsSync(adPath)) pass('add-entry CLI --dry-run writes nothing and accepts a payload path containing dashes');
    else fail('add-entry CLI --dry-run should not write');

    const realOut = JSON.parse(execFileSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), payloadPath], { env, encoding: 'utf-8' }));
    if (realOut.cv.status === 'added' && realOut.articleDigest.status === 'created' &&
        readFileSync(cvPath, 'utf-8').includes('- **CliProj**') && readFileSync(adPath, 'utf-8').includes('## CliProj')) {
      pass('add-entry CLI real run writes cv.md + creates article-digest.md');
    } else {
      fail(`add-entry CLI real run => ${JSON.stringify(realOut)}`);
    }

    const rerun = JSON.parse(execFileSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), payloadPath], { env, encoding: 'utf-8' }));
    if (rerun.cv.status === 'duplicate' && rerun.articleDigest.status === 'duplicate') pass('add-entry CLI re-run is idempotent');
    else fail(`add-entry CLI re-run => ${JSON.stringify(rerun)}`);
  } finally {
    rmSync(cliTmp, { recursive: true, force: true });
  }

  // Non-Latin CVs (#2849). normalizeKey stripped [^a-z0-9], so every heading and
  // dedupKey in a Japanese/Russian/Hindi CV keyed to '' — which made `add`
  // UNUSABLE, not inaccurate: the non-empty-dedupKey guard rejected a key the
  // user had supplied, and two different headings both keying to '' matched
  // each other, so an entry could land under the wrong section.
  {
    const jpTmp = mkdtempSync(join(tmpdir(), 'scope-add-jp-'));
    try {
      const cvPath = join(jpTmp, 'cv.md');
      writeFileSync(cvPath, '# CV\n\n## \u30D7\u30ED\u30B8\u30A7\u30AF\u30C8\n\n- \u65E2\u5B58\n\n## \u8077\u52D9\u7D4C\u6B74\n\n- \u65E2\u5B58\n');
      const payloadPath = join(jpTmp, 'p.json');
      writeFileSync(payloadPath, JSON.stringify({ cv: {
        section: '\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8',
        dedupKey: '\u30D5\u30E9\u30A6\u30C9\u30B7\u30FC\u30EB\u30C9',
        entry: '- **\u30D5\u30E9\u30A6\u30C9\u30B7\u30FC\u30EB\u30C9**',
      } }));
      const env = { ...process.env, SCOPE_CV: cvPath };
      const out = JSON.parse(execFileSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), payloadPath], { env, encoding: 'utf-8' }));
      out.cv.status === 'added'
        ? pass('add-entry: a non-Latin dedupKey is accepted and the entry is added (#2849)')
        : fail(`add-entry: non-Latin payload => ${JSON.stringify(out.cv)}`);

      const rerun = JSON.parse(execFileSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), payloadPath], { env, encoding: 'utf-8' }));
      rerun.cv.status === 'duplicate'
        ? pass('add-entry: a non-Latin entry is idempotent on re-run (#2849)')
        : fail(`add-entry: non-Latin re-run => ${JSON.stringify(rerun.cv)}`);

      // A different heading must not collide via a shared empty key.
      const p2 = join(jpTmp, 'p2.json');
      writeFileSync(p2, JSON.stringify({ cv: {
        section: '\u8077\u52D9\u7D4C\u6B74',
        dedupKey: '\u5225\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8',
        entry: '- **\u5225\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8**',
      } }));
      execFileSync(NODE, [join(ROOT, 'src/applications/add-entry.mjs'), p2], { env, encoding: 'utf-8' });
      const finalCv = readFileSync(cvPath, 'utf-8');
      const [projSection, workSection] = finalCv.split('## \u8077\u52D9\u7D4C\u6B74');
      (workSection || '').includes('\u5225\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8') && !projSection.includes('\u5225\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8')
        ? pass('add-entry: two different non-Latin sections stay distinct (#2849)')
        : fail(`add-entry: entry landed under the wrong non-Latin section:\n${finalCv}`);
    } finally {
      rmSync(jpTmp, { recursive: true, force: true });
    }
  }

} catch (e) {
  fail(`add-entry tests crashed: ${e.message}`);
}
