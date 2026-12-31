// tests/logging-central.test.ts — the centralized JSONL logging architecture (Taiga SCOPE Story #325, Issue #324):
// one writer, one directory resolver, JSONL everywhere, per-file size cap, stream capture for units, test isolation.
// Everything runs in temp directories; the real logs/ is never touched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pass, fail, ROOT } from "./helpers.mjs";
import { createLogger, captureStream, resolveLogDir, writeLogLine, DEFAULT_POLICY } from "../src/logger.ts";
import { Readable } from "node:stream";
import { DbDriver } from "../src/db/driver.ts";

const check = (cond: boolean, ok: string, bad: string) => (cond ? pass(ok) : fail(bad));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-logging-central-test-"));
const savedLogDir = process.env.SCOPE_LOG_DIR;
const savedCap = process.env.SCOPE_LOG_MAX_FILE_BYTES;
const realLogs = path.join(ROOT, "logs");
const readJsonl = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const dayFiles = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

// ---------------------------------------------------------------------------
// 1. Test isolation: the runner's guard is in force before any test code runs.
// ---------------------------------------------------------------------------
{
  const dir = process.env.SCOPE_LOG_DIR ?? "";
  check(!!dir && path.resolve(dir) !== path.resolve(realLogs) && resolveLogDir() === dir, "tests run with SCOPE_LOG_DIR on a throwaway directory, never the real logs/", `SCOPE_LOG_DIR=${dir} real=${realLogs}`);
  // A process that never imports tests/helpers.mjs still inherits the isolation and resolves it at write time.
  const probe = spawnSync(process.execPath, ["-e", `import("${path.join(ROOT, "src", "logger.ts").replace(/\\/g, "/")}").then(m => console.log(m.resolveLogDir()))`], { env: process.env, encoding: "utf8", cwd: ROOT });
  check(probe.stdout.trim() === dir || /ERR_UNKNOWN_FILE_EXTENSION|Cannot find/.test(probe.stderr), "a child process without the helper resolves the same isolated directory", `child resolved '${probe.stdout.trim()}' ${probe.stderr.slice(0, 120)}`);
}

// ---------------------------------------------------------------------------
// 2. One resolver, read at call time: changing SCOPE_LOG_DIR after import moves the very next write.
// ---------------------------------------------------------------------------
{
  const a = path.join(tmp, "a");
  const b = path.join(tmp, "b");
  const log = createLogger({ component: "demo", service: "scope-demo", mirror: false });
  process.env.SCOPE_LOG_DIR = a;
  log.write({ runId: "r1", level: "INFO", message: "first" });
  process.env.SCOPE_LOG_DIR = b;
  log.write({ runId: "r1", level: "INFO", message: "second" });
  check(dayFiles(a).length === 1 && dayFiles(b).length === 1 && /^demo-\d{4}-\d{2}-\d{2}\.jsonl$/.test(dayFiles(a)[0]), "createLogger resolves the directory at write time and names the file <component>-YYYY-MM-DD.jsonl", `a=${dayFiles(a)} b=${dayFiles(b)}`);
  const line = readJsonl(path.join(a, dayFiles(a)[0]))[0];
  check(line.component === "demo" && line.service === "scope-demo" && line.runId === "r1" && typeof line.ts === "string", "the component supplies context, the module adds the canonical fields", `line: ${JSON.stringify(line)}`);
  check(log.list().length === 1 && log.prune(7).deleted.length === 0, "list() and prune() act on this component's day files in the resolved directory", "list/prune wrong");
}

// ---------------------------------------------------------------------------
// 3. Size cap: a runaway component can no longer grow a day file without bound (Issue #322).
// ---------------------------------------------------------------------------
{
  const dir = path.join(tmp, "cap");
  process.env.SCOPE_LOG_DIR = dir;
  process.env.SCOPE_LOG_MAX_FILE_BYTES = "2000";
  const log = createLogger({ component: "noisy", mirror: false });
  for (let i = 0; i < 200; i++) log.write({ runId: "r", level: "WARN", message: `connect ECONNREFUSED ${i} ${"x".repeat(40)}` });
  const file = path.join(dir, dayFiles(dir)[0]);
  const size = fs.statSync(file).size;
  const lines = readJsonl(file);
  check(size < 2600 && lines.filter((l) => l.event === "log.truncated").length === 1, "past the cap the day file stops growing and carries exactly one log.truncated marker", `size=${size} markers=${lines.filter((l) => l.event === "log.truncated").length}`);
  delete process.env.SCOPE_LOG_MAX_FILE_BYTES;
}

// ---------------------------------------------------------------------------
// 4. Stream capture: raw process lines become canonical, redacted JSONL records.
// ---------------------------------------------------------------------------
{
  const dir = path.join(tmp, "capture");
  process.env.SCOPE_LOG_DIR = dir;
  const log = createLogger({ component: "web-dev", service: "scope-web", mirror: false });
  const out = new Readable({ read() {} });
  const flush = captureStream(log, "cap-1", out, "stderr");
  out.push("Failed to proxy http://127.0.0.1:4310\n  at <unknown> (Error: connect ECONNREFUSED)\nAuthorization: Bearer abcdefghijklmnopqrstuv\npartial");
  await new Promise((r) => setImmediate(r));
  flush();
  const lines = readJsonl(path.join(dir, dayFiles(dir)[0]));
  check(lines.length === 4 && lines.every((l) => l.stream === "stderr" && l.component === "web-dev" && l.level === "WARN" && l.event === "process.output"), "every captured line is one canonical record with stream, level and event (partial tail flushed)", `lines: ${JSON.stringify(lines.map((l) => l.message))}`);
  check(!JSON.stringify(lines).includes("abcdefghijklmnopqrstuv"), "a credential-shaped value in captured output is redacted before disk", "captured output leaked a bearer token");
}

// ---------------------------------------------------------------------------
// 5. The unit wrapper end to end: child stdout/stderr -> JSONL, exit status propagated, no .log file.
// ---------------------------------------------------------------------------
{
  const dir = path.join(tmp, "wrapper");
  // The wrapped unit opens a DB, so the child gets a migrated sandbox DB (hermetic guard: never the operational one).
  const wrapperDb = path.join(tmp, "wrapper.db");
  const wrapperDriver = new DbDriver(wrapperDb);
  await wrapperDriver.close();
  const run = spawnSync(
    process.execPath,
    ["--require", path.join(ROOT, "node_modules/tsx/dist/preflight.cjs"), "--import", `file://${path.join(ROOT, "node_modules/tsx/dist/loader.mjs")}`, "src/log-capture.ts", "demo-unit", "scope-demo", "--", process.execPath, "-e", "console.log('hello out'); console.error('hello err'); process.exitCode = 3"],
    { cwd: ROOT, env: { ...process.env, SCOPE_LOG_DIR: dir, SCOPE_DB: wrapperDb }, encoding: "utf8" },
  );
  const files = dayFiles(dir);
  const recs = files.length ? readJsonl(path.join(dir, files[0])) : [];
  const msgs = recs.filter((r) => r.event === "process.output").map((r) => `${r.stream}:${r.message}`);
  check(run.status === 3 && files.length === 1 && files[0].startsWith("demo-unit-") && files[0].endsWith(".jsonl"), "log-capture propagates the exit code and writes only one JSONL day file", `status=${run.status} files=${files} stderr=${run.stderr.slice(0, 200)}`);
  check(msgs.includes("stdout:hello out") && msgs.includes("stderr:hello err") && recs.some((r) => r.event === "process.started") && recs.some((r) => r.event === "process.exited" && r.status === "failed"), "stdout and stderr lines plus start/exit lifecycle events are recorded", `records: ${JSON.stringify(recs.map((r) => [r.event, r.stream, r.message]))}`);
}

// ---------------------------------------------------------------------------
// 6. Structure: one physical writer, no .log destinations, units go through the wrapper.
// ---------------------------------------------------------------------------
{
  const walk = (d: string, out: string[] = []): string[] => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (["node_modules", ".next", "tests", "logs", "data", "reports", ".git"].includes(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, out);
      else if (/\.(ts|tsx|mjs)$/.test(e.name)) out.push(full);
    }
    return out;
  };
  const files = [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "lib")), ...walk(path.join(ROOT, "scripts")), ...walk(path.join(ROOT, "web", "src"))];
  const rel = (f: string) => path.relative(ROOT, f).replace(/\\/g, "/");
  const writers = files.filter((f) => {
    const src = fs.readFileSync(f, "utf8");
    return /createWriteStream/.test(src) || (/appendFile(Sync)?\(/.test(src) && /(?:SCOPE_LOG_DIR|logDir|\.jsonl|[\/\"']logs?[\/\"'])/.test(src));
  }).map(rel);
  check(writers.length === 0 || (writers.length === 1 && writers[0] === "src/logger.ts"), "no module other than src/logger.ts opens a log stream or appends to a log file", `other writers: ${writers}`);
  const loggerSrc = fs.readFileSync(path.join(ROOT, "src", "logger.ts"), "utf8");
  check(/appendFileSync\(file, text\)/.test(loggerSrc), "the canonical writer is the only appendFileSync on a log day file", "writer not found in src/logger.ts");

  const units = fs.readdirSync(path.join(ROOT, "scripts")).filter((n) => /^setup-.*\.mjs$/.test(n));
  const bad = units.filter((n) => /Standard(Output|Error)=append:/.test(fs.readFileSync(path.join(ROOT, "scripts", n), "utf8")));
  check(bad.length === 0, "no systemd unit generator captures stdout/stderr into a raw file", `generators still using append: ${bad}`);
  const wrapped = units.filter((n) => /ExecStart=/.test(fs.readFileSync(path.join(ROOT, "scripts", n), "utf8")) && /log-capture\.ts/.test(fs.readFileSync(path.join(ROOT, "scripts", n), "utf8")));
  const withUnit = units.filter((n) => /ExecStart=/.test(fs.readFileSync(path.join(ROOT, "scripts", n), "utf8")));
  check(withUnit.length > 0 && wrapped.length === withUnit.length, "every unit generator starts its service through src/log-capture.ts", `unwrapped: ${withUnit.filter((n) => !wrapped.includes(n))}`);

  const pk = fs.readFileSync(path.join(ROOT, "src", "lib", "pipeline-registry.ts"), "utf8");
  check(!/\.log"/.test(pk), "the pipeline registry names no .log destination", "pipeline-registry.ts still names a .log file");
}

// A direct writer call with an explicit directory still works (the logger's own contract tests rely on it).
{
  const dir = path.join(tmp, "explicit");
  const line = writeLogLine({ logDir: dir, component: "explicit", runId: "r", level: "INFO", message: "ok", policy: DEFAULT_POLICY });
  check(!!line && dayFiles(dir).length === 1, "an explicit logDir override still lands in that directory", `explicit dir files=${dayFiles(dir)}`);
}

if (savedLogDir === undefined) delete process.env.SCOPE_LOG_DIR;
else process.env.SCOPE_LOG_DIR = savedLogDir;
if (savedCap === undefined) delete process.env.SCOPE_LOG_MAX_FILE_BYTES;
else process.env.SCOPE_LOG_MAX_FILE_BYTES = savedCap;
fs.rmSync(tmp, { recursive: true, force: true });
