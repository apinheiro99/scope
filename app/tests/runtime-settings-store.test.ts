// PostgreSQL runtime-settings regression coverage.
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import {
  getRuntimeSettingsAsync,
  setSchedulerJobSchedule,
  upsertRuntimeSettingRowsAsync,
} from '../lib/runtime-settings-store.ts';

const SEEDED_RETENTION_DAYS = 14;
let seq = 0;
const freshDb = () => new DbDriver(`runtime-settings-${++seq}`);
const check = (ok: boolean, msg: string, detail?: unknown) => ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`);

{
  const db = freshDb();
  const s = await getRuntimeSettingsAsync(db);
  check(
    s.intakeEnabled === false && s.pollIntervalMinutes === 10 &&
    s.scanEnabled === false && s.scanPollIntervalMinutes === 360 &&
    s.rankEnabled === false && s.rankPollIntervalMinutes === 10 &&
    s.discoveryEnabled === false && s.discoveryPollIntervalMinutes === 1440,
    'canonical PostgreSQL baseline seeds the four scheduler jobs with expected cadences',
    s,
  );
  await db.close();
}

{
  const db = freshDb();
  await setSchedulerJobSchedule(db, 'rank', { enabled: true, pollIntervalMinutes: 120 });
  const s = await getRuntimeSettingsAsync(db);
  check(
    s.rankEnabled === true && s.rankPollIntervalMinutes === 120 &&
    s.scanEnabled === false && s.discoveryEnabled === false && s.intakeEnabled === false,
    'rank scheduler patch is isolated from the other scheduler jobs',
    s,
  );
  await db.close();
}

{
  const db = freshDb();
  await db.exec('DELETE FROM scheduler_jobs');
  let message = '';
  try { await getRuntimeSettingsAsync(db); } catch (e) { message = e instanceof Error ? e.message : String(e); }
  check(/unavailable/.test(message) && message.includes('rank') && message.includes('discovery'),
    'missing scheduler rows fail explicitly instead of fabricating defaults', message);
  await db.close();
}

{
  const db = freshDb();
  await setSchedulerJobSchedule(db, 'discovery', { enabled: true, pollIntervalMinutes: 720 });
  const s = await getRuntimeSettingsAsync(db);
  check(
    s.discoveryEnabled === true && s.discoveryPollIntervalMinutes === 720 &&
    s.rankEnabled === false && s.scanEnabled === false && s.intakeEnabled === false,
    'discovery scheduler patch is isolated from rank/scan/intake',
    s,
  );
  await db.close();
}

{
  const db = freshDb();
  const s = await getRuntimeSettingsAsync(db);
  check(s.emailLookbackDays === 7 && s.concurrency === 5,
    'email lookback/concurrency remain independent runtime settings', s);
  await db.close();
}

{
  const db = freshDb();
  await db.exec("DELETE FROM runtime_settings WHERE key = 'scheduler_occurrences_retention_days'");
  const s = await getRuntimeSettingsAsync(db);
  const row = (await db.query("SELECT value FROM runtime_settings WHERE key = 'scheduler_occurrences_retention_days'"))[0];
  check(
    s.schedulerOccurrencesRetentionDays === SEEDED_RETENTION_DAYS &&
    s.schedulerOccurrencesRetentionDaysAnomaly === true &&
    s.schedulerOccurrencesRetentionDaysRepaired === true &&
    row?.value === String(SEEDED_RETENTION_DAYS),
    'missing scheduler retention setting is repaired and reported as an anomaly',
    { s, row },
  );
  await db.close();
}

{
  const db = freshDb();
  await upsertRuntimeSettingRowsAsync(db, { scheduler_occurrences_retention_days: 'not-a-number' }, new Date().toISOString());
  const s = await getRuntimeSettingsAsync(db);
  const row = (await db.query("SELECT value FROM runtime_settings WHERE key = 'scheduler_occurrences_retention_days'"))[0];
  check(
    s.schedulerOccurrencesRetentionDays === SEEDED_RETENTION_DAYS &&
    s.schedulerOccurrencesRetentionDaysAnomaly === true &&
    s.schedulerOccurrencesRetentionDaysRepaired === true &&
    row?.value === String(SEEDED_RETENTION_DAYS),
    'invalid scheduler retention setting is repaired durably',
    { s, row },
  );
  await db.close();
}

{
  const db = freshDb();
  await upsertRuntimeSettingRowsAsync(db, { scheduler_occurrences_retention_days: '21' }, new Date().toISOString());
  const s = await getRuntimeSettingsAsync(db);
  check(
    s.schedulerOccurrencesRetentionDays === 21 &&
    s.schedulerOccurrencesRetentionDaysAnomaly === false &&
    s.schedulerOccurrencesRetentionDaysRepaired === false,
    'valid scheduler retention setting is preserved',
    s,
  );
  await db.close();
}
