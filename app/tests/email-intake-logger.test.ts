import { DbDriver } from "../src/db/driver.ts";
// tests/email-intake-logger.test.ts — regression tests for
// lib/email-intake-logger.ts: redaction, retention, runId requirement, and
// JSONL round-trip (Taiga Story #375, Task #380).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pass, fail } from './helpers.mjs';
import * as logger from '../lib/email-intake-logger.ts';
import { resolveLogDir } from '../src/logger.ts';
import { systemToday } from '../src/system-time.ts';

// The log directory is the canonical resolver's (SCOPE_LOG_DIR, isolated by tests/helpers.mjs), read at write time.
// The operational day of every log line comes from the server/container clock (Story #878). SCOPE_DB points at
// a migrated sandbox DB only because the code under test opens a DB; it carries no time setting.
const tzDir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-intake-logger-tz-'));
const tzDb = path.join(tzDir, 'scope-test');
new DbDriver(tzDb).close();
const previousScopeDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = tzDb;
// ---------------------------------------------------------------------------
// redact() — secret-shaped keys and values
// ---------------------------------------------------------------------------
{
    const input = {
        access_token: 'not-a-abc123def456',
        refresh_token: 'xyz789',
        Authorization: 'Bearer abcdefghijklmno',
        nested: { api_key: 'not-a-sk-secret-value-here', password: 'not-a-hunter2222', ok: 'fine' },
        note: 'contains Bearer aaaaaaaaaaaaaaaa token inline',
    };
    const out = logger.redact(input);
    if (out.access_token === '[REDACTED]' &&
        out.refresh_token === '[REDACTED]' &&
        out.Authorization === '[REDACTED]' &&
        out.nested.api_key === '[REDACTED]' &&
        out.nested.password === '[REDACTED]' &&
        out.nested.ok === 'fine' &&
        !out.note.includes('aaaaaaaaaaaaaaaa')) {
        pass('redact() strips secret-shaped keys at any depth and inline bearer tokens');
    }
    else {
        fail(`redact() did not fully redact: ${JSON.stringify(out)}`);
    }
}
// ---------------------------------------------------------------------------
// logEvent() requires runId, writes valid JSONL with required fields
// ---------------------------------------------------------------------------
{
    let threw = false;
    try {
        logger.logEvent({ level: 'INFO', step: 'job.start', message: 'no runId' });
    }
    catch {
        threw = true;
    }
    if (threw)
        pass('logEvent() rejects a missing runId');
    else
        fail('logEvent() should have thrown without a runId');
}
{
    const runId = 'email-intake-19700101-000000-test';
    const line = logger.logEvent({ runId, level: 'ERROR', step: 'job.error', message: 'test event', metadata: { password: 'not-a-shh-secret1' } });
    if (line.runId === runId && line.level === 'ERROR' && line.component === 'email-intake' && line.metadata.password === '[REDACTED]' && typeof line.ts === 'string') {
        pass('logEvent() writes a structured line with required fields and redacted metadata');
    }
    else {
        fail(`logEvent() produced unexpected line: ${JSON.stringify(line)}`);
    }
    // Verify it actually landed on disk as JSONL for today's file.
    const files = logger.listLogFiles();
    const today = systemToday(); // log day files are named by the operational (ET) day
    if (files.some((f) => f.includes(today))) {
        pass("logEvent() appends to today's JSONL file");
    }
    else {
        fail(`expected a log file for ${today}, got: ${JSON.stringify(files)}`);
    }
    const todayFile = path.join(resolveLogDir(), `email-intake-${today}.jsonl`);
    const content = fs.readFileSync(todayFile, 'utf8').trim().split('\n');
    const parsed = JSON.parse(content[content.length - 1]);
    if (parsed.runId === runId && parsed.step === 'job.error') {
        pass('the appended line is valid JSON and matches what was logged');
    }
    else {
        fail(`last line did not round-trip: ${JSON.stringify(parsed)}`);
    }
}
// ---------------------------------------------------------------------------
// sanitizeSubject / maskSender — never persist a full body or address
// ---------------------------------------------------------------------------
{
    const masked = logger.maskSender('Recruiter Team <jane.doe@greenhouse.io>');
    if (masked.startsWith('j***@') && masked.endsWith('greenhouse.io') && !masked.includes('jane.doe')) {
        pass('maskSender() masks the local part and keeps only the domain');
    }
    else {
        fail(`maskSender() produced: ${masked}`);
    }
    const long = 'x'.repeat(200);
    const short = logger.sanitizeSubject(long, 50);
    if (short.length <= 51 && short.endsWith('…')) {
        pass('sanitizeSubject() truncates long subjects');
    }
    else {
        fail(`sanitizeSubject() did not truncate: length=${short.length}`);
    }
}
// ---------------------------------------------------------------------------
// pruneOldLogs() — retention by day count only, keyed off filename date
// ---------------------------------------------------------------------------
{
    fs.mkdirSync(resolveLogDir(), { recursive: true });
    const oldName = 'email-intake-2000-01-01.jsonl';
    const oldPath = path.join(resolveLogDir(), oldName);
    fs.writeFileSync(oldPath, '{}\n');
    const { deleted } = logger.pruneOldLogs();
    if (deleted.includes(oldName) && !fs.existsSync(oldPath)) {
        pass('pruneOldLogs() deletes a file older than RETENTION_DAYS, keyed off its filename date');
    }
    else {
        fail(`pruneOldLogs() did not delete the old file: deleted=${JSON.stringify(deleted)}`);
    }
    const today = systemToday(); // log day files are named by the operational (ET) day
    const todayPath = path.join(resolveLogDir(), `email-intake-${today}.jsonl`);
    if (fs.existsSync(todayPath)) {
        pass("pruneOldLogs() keeps today's file");
    }
    else {
        fail("pruneOldLogs() unexpectedly removed today's file");
    }
}
// ---------------------------------------------------------------------------
// generateRunId() — matches the documented format and is unique per call
// ---------------------------------------------------------------------------
{
    const id1 = logger.generateRunId();
    const id2 = logger.generateRunId();
    const re = /^email-intake-\d{8}-\d{6}-[0-9a-f]{4}$/;
    if (re.test(id1) && re.test(id2) && id1 !== id2) {
        pass('generateRunId() matches the documented format and is unique per call');
    }
    else {
        fail(`generateRunId() produced: ${id1}, ${id2}`);
    }
}
if (previousScopeDb === undefined)
    delete process.env.SCOPE_DB;
else
    process.env.SCOPE_DB = previousScopeDb;
fs.rmSync(tzDir, { recursive: true, force: true });
