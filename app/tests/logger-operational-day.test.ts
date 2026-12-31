// tests/logger-operational-day.test.ts — Taiga SCOPE Story #362 / Issue #372: the daily log file AND the timestamp inside each
// line follow the SERVER/CONTAINER clock (Task #879; the process zone is pinned per block via TZ).
// A file for "tomorrow" must not start at 8 PM New York time, and the stamp carries the zone's real offset (no UTC, no fixed offset).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pass, fail } from './helpers.mjs';
import { dayLogPath, pruneLogsByRetention, writeLogLine } from '../src/logger.ts';
const priorTz = process.env.TZ;
process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
const name = (iso: string) => path.basename(dayLogPath('/x', 'svc', new Date(iso)));

check(name('2026-10-12T00:30:00Z') === 'svc-2026-10-11.jsonl', '20:30 ET (00:30Z) is still the 10-11 file', name('2026-10-12T00:30:00Z'));
check(name('2026-10-12T03:30:00Z') === 'svc-2026-10-11.jsonl', '23:30 ET (03:30Z) is still the 10-11 file', name('2026-10-12T03:30:00Z'));
check(name('2026-10-12T04:30:00Z') === 'svc-2026-10-12.jsonl', '00:30 ET (04:30Z) starts the 10-12 file', name('2026-10-12T04:30:00Z'));
check(name('2026-11-02T04:59:00Z') === 'svc-2026-11-01.jsonl' && name('2026-11-02T05:01:00Z') === 'svc-2026-11-02.jsonl', 'DST fall-back day rotates at 05:00Z', 'fall-back');
check(name('2026-03-09T03:59:00Z') === 'svc-2026-03-08.jsonl' && name('2026-03-09T04:01:00Z') === 'svc-2026-03-09.jsonl', 'DST spring-forward day rotates at 04:00Z', 'spring-forward');

const rmAll = (d: string) => { for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f)); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-logday-'));
try {
  const line = writeLogLine({ logDir: dir, component: 'svc', runId: 'r1', level: 'INFO', message: 'late evening', ts: '2026-10-12T03:30:00.000Z', date: new Date('2026-10-12T03:30:00Z'), policy: { level: 'DEBUG', redactionEnabled: true, retentionDays: 7 } });
  const files = fs.readdirSync(dir);
  const body = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8').trim());
  check(files.length === 1 && files[0] === 'svc-2026-10-11.jsonl', 'a 23:30 ET line lands in the 10-11 file', JSON.stringify(files));
  check(body.ts === '2026-10-12T03:30:00.000Z' && !!line, 'an explicit ts is written as given (callers that pass one own its format)', JSON.stringify(body.ts));
  rmAll(dir);
  const auto = writeLogLine({ logDir: dir, component: 'svc', runId: 'r1', level: 'INFO', message: 'late evening', date: new Date('2026-10-12T03:30:00.123Z'), policy: { level: 'DEBUG', redactionEnabled: true, retentionDays: 7 } });
  check(auto?.ts === '2026-10-11T23:30:00.123-04:00', 'the default ts is written in the process zone with its real offset, matching the file day', String(auto?.ts));
  const winter = writeLogLine({ logDir: dir, component: 'svc', runId: 'r1', level: 'INFO', message: 'winter', date: new Date('2026-01-15T12:00:00Z'), policy: { level: 'DEBUG', redactionEnabled: true, retentionDays: 7 } });
  check(winter?.ts === '2026-01-15T07:00:00.000-05:00', 'the offset follows DST of the zone (-05:00 in winter)', String(winter?.ts));

  // Another process zone, same code: Tokyo rotates at Tokyo midnight and stamps +09:00.
  process.env.TZ = 'Asia/Tokyo';
  check(name('2026-10-12T14:59:00Z') === 'svc-2026-10-12.jsonl' && name('2026-10-12T15:01:00Z') === 'svc-2026-10-13.jsonl', 'Tokyo process zone: the file rotates at 15:00Z (Tokyo midnight)', name('2026-10-12T15:01:00Z'));
  const tk = writeLogLine({ logDir: dir, component: 'svc2', runId: 'r1', level: 'INFO', message: 'tokyo', date: new Date('2026-10-12T15:01:00.500Z'), policy: { level: 'DEBUG', redactionEnabled: true, retentionDays: 7 } });
  check(tk?.ts === '2026-10-13T00:01:00.500+09:00' && fs.existsSync(path.join(dir, 'svc2-2026-10-13.jsonl')), 'Tokyo process zone: stamp is +09:00 and the line lands in the file of the same Tokyo day', String(tk?.ts));
  process.env.TZ = 'America/New_York';

  // retention counts days of the process zone: at 23:30 ET on 10-11 with 7 days, 10-04 stays and 10-03 goes
  for (const d of ['2026-10-03', '2026-10-04', '2026-10-11']) fs.writeFileSync(path.join(dir, `ret-${d}.jsonl`), '{}\n');
  const { deleted } = pruneLogsByRetention(dir, 'ret', 7, new Date('2026-10-12T03:30:00Z'));
  check(deleted.length === 1 && deleted[0] === 'ret-2026-10-03.jsonl', 'retention is measured in days of the process zone (keeps 10-04, drops 10-03)', JSON.stringify(deleted));
} finally {
  if (priorTz === undefined) delete process.env.TZ; else process.env.TZ = priorTz;
  fs.rmSync(dir, { recursive: true, force: true });
}
