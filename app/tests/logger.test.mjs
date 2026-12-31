// tests/logger.test.mjs — focused regression tests for the shared logger
// (src/logger.ts, Taiga SCOPE Story #5 / Task #23). Proves: a credential-
// shaped payload is redacted before it reaches disk, the produced file is
// valid JSONL, non-sensitive fields survive intact, and the runtime_settings
// policy read drives level/redaction/retention. Uses an isolated mkdtemp
// directory for every write — never touches app/logs/*.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { redact, writeLogLine, pruneLogsByRetention, listLogFiles, readLoggingPolicy, DEFAULT_POLICY, LEVELS } from "../src/logger.ts";
import { DbDriver } from "../src/db/driver.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-logger-test-"));
const LOG_DIR = path.join(tmpDir, "logs", "test-component");
const COMPONENT = "test-component";

// ---------------------------------------------------------------------------
// Synthetic-secret redaction — never a real credential in this test.
// ---------------------------------------------------------------------------
{
  const SYNTHETIC_TOKEN = "synthetic-not-a-real-secret-0000000000";
  const line = writeLogLine({
    logDir: LOG_DIR,
    component: COMPONENT,
    runId: "run-1",
    level: "ERROR",
    step: "test.step",
    message: "payload with a synthetic credential",
    metadata: {
      password: SYNTHETIC_TOKEN,
      access_token: SYNTHETIC_TOKEN,
      nested: { api_key: SYNTHETIC_TOKEN, harmless: "keep-me" },
      note: `Bearer ${SYNTHETIC_TOKEN}`,
    },
  });

  if (
    line &&
    line.metadata.password === "[REDACTED]" &&
    line.metadata.access_token === "[REDACTED]" &&
    line.metadata.nested.api_key === "[REDACTED]" &&
    line.metadata.nested.harmless === "keep-me" &&
    !line.metadata.note.includes(SYNTHETIC_TOKEN)
  ) {
    pass("writeLogLine() redacts credential-shaped fields in the returned line");
  } else {
    fail(`writeLogLine() did not fully redact in-memory: ${JSON.stringify(line)}`);
  }

  const todayFile = fs.readdirSync(LOG_DIR).find((f) => f.startsWith(COMPONENT));
  const raw = fs.readFileSync(path.join(LOG_DIR, todayFile), "utf8");

  if (!raw.includes(SYNTHETIC_TOKEN)) {
    pass("the synthetic secret never reaches the file on disk");
  } else {
    fail("synthetic secret found in the written log file — redaction failed before write");
  }

  // -------------------------------------------------------------------------
  // Valid JSONL + non-sensitive fields intact.
  // -------------------------------------------------------------------------
  const lines = raw.trim().split("\n");
  let allValidJson = true;
  let parsedLast;
  for (const l of lines) {
    try {
      parsedLast = JSON.parse(l);
    } catch {
      allValidJson = false;
    }
  }
  if (allValidJson) {
    pass("every line in the log file is valid JSON (JSONL)");
  } else {
    fail("at least one line in the log file is not valid JSON");
  }

  if (
    parsedLast.runId === "run-1" &&
    parsedLast.step === "test.step" &&
    parsedLast.level === "ERROR" &&
    parsedLast.component === COMPONENT &&
    parsedLast.metadata.nested.harmless === "keep-me"
  ) {
    pass("non-sensitive fields (runId, step, level, component, harmless value) survive redaction intact");
  } else {
    fail(`non-sensitive fields did not survive intact: ${JSON.stringify(parsedLast)}`);
  }
}

// ---------------------------------------------------------------------------
// runId is mandatory.
// ---------------------------------------------------------------------------
{
  let threw = false;
  try {
    writeLogLine({ logDir: LOG_DIR, component: COMPONENT, runId: "", level: "INFO", message: "no runId" });
  } catch {
    threw = true;
  }
  if (threw) pass("writeLogLine() rejects a missing runId");
  else fail("writeLogLine() should have thrown without a runId");
}

// ---------------------------------------------------------------------------
// Level filtering.
// ---------------------------------------------------------------------------
{
  const filtered = writeLogLine({
    logDir: LOG_DIR,
    component: COMPONENT,
    runId: "run-2",
    level: "DEBUG",
    message: "below policy level",
    policy: { level: "WARN", redactionEnabled: true, retentionDays: 7 },
  });
  if (filtered === null) {
    pass("writeLogLine() filters out an event below the configured policy level");
  } else {
    fail("writeLogLine() should have returned null for a below-level event");
  }
}

// ---------------------------------------------------------------------------
// readLoggingPolicy() — reads log_level / log_redaction_enabled /
// log_retention_days from runtime_settings via DbDriver, per Story #4 seeds.
// ---------------------------------------------------------------------------
{
  const dbPath = path.join(tmpDir, "policy.db");
  const db = new DbDriver(dbPath);
  // The logging migration seeds these keys (v30). The fallback is the contract for a database where the rows are absent, so remove them first.
  await db.exec("DELETE FROM runtime_settings WHERE key IN ('log_level', 'log_redaction_enabled', 'log_retention_days')");
  const fallback = await readLoggingPolicy(db);
  if (fallback.level === DEFAULT_POLICY.level && fallback.redactionEnabled === DEFAULT_POLICY.redactionEnabled && fallback.retentionDays === DEFAULT_POLICY.retentionDays) {
    pass("readLoggingPolicy() falls back to DEFAULT_POLICY when runtime_settings has no rows");
  } else {
    fail(`readLoggingPolicy() fallback mismatch: ${JSON.stringify(fallback)}`);
  }

  const now = new Date().toISOString();
  await db.exec(
    `INSERT INTO runtime_settings (key, value, updated_at) VALUES
      ('log_level', 'WARN', ?), ('log_redaction_enabled', 'false', ?), ('log_retention_days', '14', ?)`,
    [now, now, now],
  );
  const seeded = await readLoggingPolicy(db);
  if (seeded.level === "WARN" && seeded.redactionEnabled === false && seeded.retentionDays === 14) {
    pass("readLoggingPolicy() reads log_level/log_redaction_enabled/log_retention_days from runtime_settings");
  } else {
    fail(`readLoggingPolicy() did not read seeded values: ${JSON.stringify(seeded)}`);
  }

  // Even with log_redaction_enabled=false in the policy, writeLogLine() must
  // still redact — redaction is a hard invariant, not a toggle (see
  // src/logger.ts module header).
  const line = writeLogLine({
    logDir: LOG_DIR,
    component: COMPONENT,
    runId: "run-3",
    level: "CRITICAL",
    metadata: { password: "not-a-still-must-be-redacted" },
    policy: seeded,
  });
  if (line && line.metadata.password === "[REDACTED]") {
    pass("redaction still applies even when the policy reports log_redaction_enabled=false");
  } else {
    fail(`expected redaction to remain hard even with the flag off: ${JSON.stringify(line)}`);
  }

  if (!LEVELS.includes(seeded.level)) {
    fail(`policy level '${seeded.level}' is not one of the known LEVELS`);
  }

  await db.close();
}

// ---------------------------------------------------------------------------
// pruneLogsByRetention() / listLogFiles() — retention by filename date only.
// ---------------------------------------------------------------------------
{
  const oldName = `${COMPONENT}-2000-01-01.jsonl`;
  fs.writeFileSync(path.join(LOG_DIR, oldName), "{}\n");

  const { deleted } = pruneLogsByRetention(LOG_DIR, COMPONENT, 7);
  if (deleted.includes(oldName) && !fs.existsSync(path.join(LOG_DIR, oldName))) {
    pass("pruneLogsByRetention() deletes a file older than retentionDays, keyed off filename date");
  } else {
    fail(`pruneLogsByRetention() did not delete the old file: deleted=${JSON.stringify(deleted)}`);
  }

  const files = listLogFiles(LOG_DIR, COMPONENT);
  if (files.length > 0 && !files.includes(oldName)) {
    pass("listLogFiles() lists remaining files and no longer includes the pruned one");
  } else {
    fail(`listLogFiles() unexpected result: ${JSON.stringify(files)}`);
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
