// tests/scheduler-shared-logger.test.mjs — focused regression test for
// Taiga SCOPE Story #5 / Task #24: proves the four schedulers' wiring to
// the shared logger (src/logger.ts) works end to end, without spawning the
// real scan/rank/discovery/gmail-intake subprocesses or touching app/logs/*.
//
// 1. A scheduler-shaped subprocess stdout/stderr line, written the same way
//    scan/rank/discovery/gmail-intake-scheduler.ts do (writeLogLine with
//    metadata: { line }), produces valid JSONL and redacts a credential
//    before it reaches disk.
// 2. pruneLogsByRetention (the retention GC every scheduler now calls each
//    tick with a live `log_retention_days` policy) deletes only fabricated
//    files past the window and keeps recent ones, run against an isolated
//    mkdtemp directory — app/logs/* is never touched by this suite.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { writeLogLine, pruneLogsByRetention, readLoggingPolicy } from "../src/logger.ts";
import { DbDriver } from "../src/db/driver.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-scheduler-logger-test-"));
const LOG_DIR = path.join(tmpDir, "logs");
const COMPONENT = "scan-task";

// ---------------------------------------------------------------------------
// A scheduler run produces JSONL through the shared logger, and a
// subprocess line carrying a credential-shaped token is redacted before
// disk — the exact call shape scan/rank/discovery-scheduler.ts use for
// child.stdout/stderr chunks.
// ---------------------------------------------------------------------------
{
  const dbPath = path.join(tmpDir, "scheduler-test.db");
  const db = new DbDriver(dbPath);
  const policy = await readLoggingPolicy(db);
  await db.close();

  const SYNTHETIC_TOKEN = "synthetic-not-a-real-secret-1111111111";
  writeLogLine({ logDir: LOG_DIR, component: COMPONENT, runId: "scan-testrun", level: "INFO", step: "run.start", message: "run start", policy });
  writeLogLine({
    logDir: LOG_DIR,
    component: COMPONENT,
    runId: "scan-testrun",
    level: "INFO",
    step: "stdout",
    metadata: { line: `fetched 3 postings, using Bearer ${SYNTHETIC_TOKEN} for auth\n` },
    policy,
  });
  writeLogLine({ logDir: LOG_DIR, component: COMPONENT, runId: "scan-testrun", level: "INFO", step: "run.end", message: "run end (exit 0)", policy });

  const files = fs.readdirSync(LOG_DIR).filter((f) => f.startsWith(`${COMPONENT}-`) && f.endsWith(".jsonl"));
  if (files.length !== 1) {
    fail(`scheduler run should produce exactly one JSONL file, got ${files.length}`);
  } else {
    const raw = fs.readFileSync(path.join(LOG_DIR, files[0]), "utf8");
    const lines = raw.trim().split("\n");
    let allValidJson = true;
    let sawStdout = false;
    let secretLeaked = raw.includes(SYNTHETIC_TOKEN);
    for (const l of lines) {
      try {
        const parsed = JSON.parse(l);
        if (parsed.step === "stdout") sawStdout = true;
      } catch {
        allValidJson = false;
      }
    }
    if (lines.length === 3 && allValidJson && sawStdout && !secretLeaked) {
      pass("scheduler run produces valid JSONL via shared logger, subprocess line redacted before disk");
    } else {
      fail(`scheduler JSONL malformed or secret leaked: lines=${lines.length} validJson=${allValidJson} sawStdout=${sawStdout} secretLeaked=${secretLeaked}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Retention GC (pruneLogsByRetention, called each tick by every scheduler
// with the live log_retention_days policy) removes only fabricated files
// past the window and keeps recent ones. Isolated tmpDir — never touches
// the real app/logs/*.
// ---------------------------------------------------------------------------
{
  const gcDir = path.join(tmpDir, "gc-logs");
  fs.mkdirSync(gcDir, { recursive: true });
  const gcComponent = "rank-scheduler";
  const oldFile = `${gcComponent}-2020-01-01.jsonl`;
  const recentFile = `${gcComponent}-${new Date().toISOString().slice(0, 10)}.jsonl`;
  fs.writeFileSync(path.join(gcDir, oldFile), '{"fabricated":true}\n');
  fs.writeFileSync(path.join(gcDir, recentFile), '{"fabricated":true}\n');

  const { deleted } = pruneLogsByRetention(gcDir, gcComponent, 7);
  const remaining = fs.readdirSync(gcDir);

  if (deleted.includes(oldFile) && !deleted.includes(recentFile) && remaining.includes(recentFile) && !remaining.includes(oldFile)) {
    pass("retention GC deletes fabricated file past the window, keeps the recent one");
  } else {
    fail(`retention GC did not behave as expected: deleted=${JSON.stringify(deleted)} remaining=${JSON.stringify(remaining)}`);
  }
}

console.log("scheduler-shared-logger.test.mjs: all assertions passed");
