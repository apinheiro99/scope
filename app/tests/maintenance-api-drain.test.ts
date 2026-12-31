// tests/maintenance-api-drain.test.ts — Taiga SCOPE Issue #347: the Observability API joins the maintenance drain.
// A backup started by ANOTHER process (a CLI such as scripts/consolidate-duplicate-postings.ts) must reach quiescence
// while the API is up: the API releases its scope-test connection while that process holds the fence and reopens it when
// the fence lifts. Real child process for the API side; temp database, temp backup dir; the operational data is never read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import { createBackup } from "../src/maintenance/backup.ts";
import { acquireOperationLock, readFence } from "../src/maintenance/state.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-api-drain-test-"));
const logEnvBefore = { dir: process.env.SCOPE_LOG_DIR, stdout: process.env.SCOPE_LOG_STDOUT };
process.env.SCOPE_LOG_DIR = path.join(tmp, "logs");
process.env.SCOPE_LOG_STDOUT = "0";
const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isolated = await createIsolatedPostgresDatabase("maintenance-api-drain");
const file = isolated.url;
const dir = path.join(tmp, "backups");
const db = new DbDriver(file);
await db.exec("UPDATE runtime_modules SET desired = 'on' WHERE module_key = 'gmail-intake'");
const flags = async () => JSON.stringify(await db.query("SELECT module_key AS job_key, CASE WHEN desired = 'on' THEN 1 ELSE 0 END AS enabled FROM runtime_modules WHERE shape = 'scheduler' ORDER BY module_key"));
const flagsBefore = await flags();

// The "API": a process that opens the database like the Observability API does and runs its fence watcher.
const apiScript = `
import { getDriver, startFenceWatcher, dbIsOpen, fencedByAnotherProcess, DbFencedError } from ${JSON.stringify(path.resolve("src/observability-api/db.ts"))};
import { acquireOperationLock } from ${JSON.stringify(path.resolve("src/maintenance/state.ts"))};
getDriver(); startFenceWatcher(50);
console.log("READY " + process.pid);
let own = null;
process.stdin.on("data", (b) => { for (const cmd of String(b).split("\\n").filter(Boolean)) {
  if (cmd === "open") console.log("open=" + dbIsOpen());
  else if (cmd === "get") { try { getDriver(); console.log("get=ok"); } catch (e) { console.log("get=" + (e instanceof DbFencedError ? "fenced" : "error")); } }
  else if (cmd === "own") { own = acquireOperationLock({ operationId: "api-own", kind: "backup", origin: "manual" }); const result = "own another=" + fencedByAnotherProcess() + " get=" + (() => { try { getDriver(); return "ok"; } catch { return "fail"; } })(); own.release(); console.log(result); }
} });`;
const api: ChildProcessWithoutNullStreams = spawn(process.execPath, ["--input-type=module", "-e", apiScript], {
  env: { ...process.env, PATH: process.env.PATH ?? "", SCOPE_DATABASE_URL: file, SCOPE_BACKUP_DIR: dir, SCOPE_LOG_DIR: path.join(tmp, "logs"), SCOPE_LOG_STDOUT: "0" },
});
let out = "";
api.stdout.on("data", (b) => (out += b));
api.stderr.on("data", (b) => (out += `[stderr] ${b}`));
const waitFor = async (re: RegExp, ms = 5000): Promise<string> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const m = out.match(re); if (m) { out = out.slice(out.indexOf(m[0]) + m[0].length); return m[0]; } }
  throw new Error(`timed out waiting for ${re}; output so far: ${out}`);
};
const ask = async (cmd: string, re: RegExp) => { api.stdin.write(`${cmd}\n`); return waitFor(re); };

try {
  await waitFor(/READY \d+/);
  check((await ask("open", /open=\w+/)) === "open=true", "before maintenance the API process has its PostgreSQL pool open", "the API pool is not open");

  // 1-3: a backup run by this (other) process drains, reaches quiescence and gets exclusive access.
  let openAtSnapshot: string | null = null;
  const res = await createBackup({
    dbPath: file, dir, origin: "manual", pollMs: 20, drainTimeoutMs: 8000,
    whileFenced: async () => { openAtSnapshot = await ask("open", /open=\w+/); },
  });
  check(res.ok, "the backup started by another process reaches quiescence and completes while the API is up", `ok=${res.ok} error=${res.error}`);
  check(openAtSnapshot === "open=false", "at exclusive work the API has released its PostgreSQL pool", `state=${openAtSnapshot}`);
  check(!readFence(dir).active, "the fence is released afterwards", "fence still active");

  // 4-5: previous state restored, nothing activated.
  check(await ask("get", /get=\w+/) === "get=ok" && (await ask("open", /open=\w+/)) === "open=true", "after the fence lifts the API reopens its connection by itself (no restart needed)", "API did not reopen");
  check((await flags()) === flagsBefore, "scheduler flags are exactly as before (gmail-intake on; scan, rank, discovery still off)", `before=${flagsBefore} after=${await flags()}`);

  // 6: safe in failure - while another process holds the fence the API refuses to reopen (no silent write path).
  const lock = acquireOperationLock({ operationId: "other-op", kind: "backup", origin: "manual" }, dir);
  await sleep(300);
  check((await ask("open", /open=\w+/)) === "open=false", "while another process holds the fence the API closes its PostgreSQL pool", "API kept the pool open under a foreign fence");
  check((await ask("get", /get=\w+/)) === "get=fenced", "while fenced the API's database accessor refuses instead of reopening", "getDriver opened under a foreign fence");
  lock.release();
  check((await ask("get", /get=\w+/)) === "get=ok", "once released, the next access reopens (repeatable lifecycle)", "no reopen after release");

  // 7: a fence owned by the API itself (its own scheduled/manual backup) does not make it close its handle.
  check((await ask("own", /own another=\w+ get=\w+/)) === "own another=false get=ok", "a fence the API itself owns is not treated as foreign (its own backup keeps working)", "own fence treated as foreign");

  // 8: repeatability - a second backup works the same way.
  const again = await createBackup({ dbPath: file, dir, origin: "manual", pollMs: 20, drainTimeoutMs: 8000 });
  check(again.ok && (await flags()) === flagsBefore, "a second maintenance cycle behaves the same and leaves the flags untouched", `ok=${again.ok} error=${again.error}`);
} finally {
  api.kill("SIGKILL");
  await db.close();
  await isolated.dispose();
  for (const [k, v] of [["SCOPE_LOG_DIR", logEnvBefore.dir], ["SCOPE_LOG_STDOUT", logEnvBefore.stdout]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(tmp, { recursive: true, force: true });
}
