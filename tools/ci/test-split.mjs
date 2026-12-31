#!/usr/bin/env node
// Shared by every project, byte for byte: do not adapt it here, change test-config.mjs.
// plan     -> recovers the timings and writes the child pipeline (ci-plan/child.yml, JSON is valid YAML)
// run <g>  -> runs one shard of group <g> and times each item
// history  -> joins the timings and publishes them for the next pipeline; joins the failures in ci-summary/failures.txt
// The number of shards follows the wall time the group really took; the time of each item only balances them (LPT).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const TARGET_MS = 90_000;
export const MAX_SHARDS = 16;
const HISTORY = "ci-history/test-durations.json";
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const positive = (ms) => Number.isFinite(ms) && ms > 0;

export function readHistory(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return {
      tests: (data.tests ?? []).filter((t) => typeof t?.path === "string" && positive(t.duration_ms)),
      wall_ms: Object.fromEntries(Object.entries(data.wall_ms ?? {}).filter(([, ms]) => positive(ms))),
    };
  } catch {
    return { tests: [], wall_ms: {} };
  }
}

export const shardCount = (wall) => Math.max(1, Math.min(Math.ceil((wall ?? 0) / TARGET_MS), MAX_SHARDS));

/** Longest Processing Time first: the longest item goes to the lightest shard. An unknown item weighs the median. */
export function buildShards(items, tests, wanted) {
  if (items.length === 0 || new Set(items).size !== items.length) throw new Error("empty or duplicated test inventory");
  const known = new Map(tests.filter((t) => items.includes(t.path)).map((t) => [t.path, t.duration_ms]));
  const sorted = [...known.values()].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 1;
  const estimate = (item) => known.get(item) ?? median;
  const shards = Array.from({ length: Math.max(1, Math.min(wanted, items.length, MAX_SHARDS)) }, () => ({ ms: 0, items: [] }));
  for (const item of [...items].sort((a, b) => estimate(b) - estimate(a) || byName(a, b))) {
    const lightest = shards.reduce((best, shard) => (shard.ms < best.ms ? shard : best));
    lightest.items.push(item);
    lightest.ms += estimate(item);
  }
  return shards.map((shard) => shard.items);
}

export function childPipeline(config, counts, reuse) {
  const jobs = {};
  if (!reuse) {
    for (const [name, group] of Object.entries(config.groups)) {
      jobs[`Tests: ${name}`] = {
        ...group.job,
        stage: "test",
        parallel: counts[name],
        // group.needs: jobs of the parent pipeline whose artifacts the tests use (a built release, for instance).
        needs: ["test-plan", ...(group.needs ?? [])].map((job) => ({ pipeline: "$PARENT_PIPELINE_ID", job })),
        script: [...(group.setup ?? []), `node tools/ci/test-split.mjs run ${name}`],
        artifacts: { when: "always", expire_in: "3 days", paths: ["ci-results/", "ci-summary/", ...(group.artifacts ?? [])] },
      };
    }
  }
  return {
    default: config.default,
    stages: ["test", "history"],
    ...jobs,
    "test-history": {
      stage: "history",
      // A red pipeline measures too, and it is the one whose failures are read.
      when: "always",
      needs: [{ pipeline: "$PARENT_PIPELINE_ID", job: "test-plan" }, ...Object.keys(jobs).map((job) => ({ job, artifacts: true }))],
      before_script: [],
      script: ["node tools/ci/test-split.mjs history"],
      artifacts: { when: "always", expire_in: "3 days", paths: ["ci-results/test-durations.json", "ci-summary/failures.txt"] },
    },
  };
}

function write(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

// The package registry keeps the last timings across branches: the default branch reuses validations and measures nothing.
function registry(args) {
  const url = `${process.env.CI_API_V4_URL}/projects/${process.env.CI_PROJECT_ID}/packages/generic/test-durations/latest/test-durations.json`;
  const ca = process.env.CI_SERVER_TLS_CA_FILE ? ["--cacert", process.env.CI_SERVER_TLS_CA_FILE] : [];
  return spawnSync("curl", ["-fsS", ...ca, "--header", `JOB-TOKEN: ${process.env.CI_JOB_TOKEN}`, ...args, url], { stdio: "inherit" }).status === 0;
}

async function plan(config) {
  mkdirSync("ci-history", { recursive: true });
  if (process.env.CI_API_V4_URL && !registry(["-o", HISTORY])) console.log("no duration history yet");
  const history = readHistory(HISTORY);
  const counts = {};
  for (const [name, group] of Object.entries(config.groups)) counts[name] = buildShards(await group.list(), history.tests, shardCount(history.wall_ms[name])).length;
  write("ci-plan/history.json", history);
  const reuse = process.env.REUSE_VALIDATION === "true";
  write("ci-plan/child.yml", childPipeline(config, counts, reuse));
  console.log(reuse ? "validation reused: no test runs again" : `shards: ${JSON.stringify(counts)}; history of ${history.tests.length} items`);
}

// group.command(item) runs one item (several at a time); group.batch(items) runs them all at once and reports the times itself.
export async function runShard(group, items) {
  if (group.batch) return group.batch(items);
  const queue = [...items];
  const tests = [];
  const failures = [];
  const one = (item) => new Promise((resolve) => {
    const { cmd, args = [], cwd = "." } = group.command(item);
    const start = performance.now();
    const output = [];
    const child = spawn(cmd, args, { cwd });
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.on("error", (error) => output.push(Buffer.from(`${error.message}\n`)));
    child.on("close", (code) => {
      tests.push({ path: item, duration_ms: Math.max(1, Math.round(performance.now() - start)) });
      const report = `== ${item}${code === 0 ? "" : ` FAILED (${code})`}\n${Buffer.concat(output).toString()}`;
      if (code !== 0) failures.push(report);
      process.stdout.write(`\n${report}`);
      resolve();
    });
  });
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await one(item);
  };
  const parallel = group.concurrency ?? Math.max(1, availableParallelism() - 1);
  await Promise.all(Array.from({ length: parallel }, worker));
  return { tests, failed: failures.length > 0, failures: failures.join("\n") };
}

async function run(config, name) {
  const group = config.groups[name];
  if (!group) throw new Error(`unknown test group ${name}`);
  const index = Number(process.env.CI_NODE_INDEX ?? 1);
  const total = Number(process.env.CI_NODE_TOTAL ?? 1);
  const all = await group.list();
  const items = buildShards(all, readHistory("ci-plan/history.json").tests, total)[index - 1] ?? [];
  console.log(`shard ${index}: ${items.length} of ${all.length} items`);
  mkdirSync("ci-results", { recursive: true });
  const start = performance.now();
  const { tests, failed, failures } = await runShard(group, items);
  write(`ci-results/durations-${name}-${index}-of-${total}.json`, { tests, wall_ms: { [name]: Math.round(performance.now() - start) } });
  if (failures) {
    mkdirSync("ci-summary", { recursive: true });
    writeFileSync(`ci-summary/failures-${name}-${index}.txt`, failures);
  }
  process.exitCode = failed ? 1 : 0;
}

function filesIn(folder, pattern) {
  try {
    return readdirSync(folder).filter((file) => pattern.test(file)).sort(byName);
  } catch {
    return []; // no shard left one
  }
}

// What was not measured (a reused validation, a shard that died before its tests) keeps the timing that `plan` recovered.
export function joinTimings() {
  const DURATIONS = /^durations-(.+)-\d+-of-(\d+)\.json$/;
  const previous = readHistory("ci-plan/history.json");
  const parts = filesIn("ci-results", DURATIONS).map((file) => {
    const [, name, total] = DURATIONS.exec(file);
    return { name, total: Number(total), ...readHistory(`ci-results/${file}`) };
  });
  if (parts.length === 0) return previous;
  const measured = parts.flatMap((part) => part.tests);
  const wall_ms = {};
  let complete = true;
  for (const [name, group] of Map.groupBy(parts, (part) => part.name)) {
    const whole = group.length === group[0].total;
    complete &&= whole;
    wall_ms[name] = whole ? group.reduce((sum, part) => sum + (part.wall_ms[name] ?? 0), 0) : previous.wall_ms[name];
  }
  complete &&= Object.keys(previous.wall_ms).every((name) => name in wall_ms);
  const paths = new Set(measured.map((t) => t.path));
  const kept = complete ? [] : previous.tests.filter((t) => !paths.has(t.path));
  return { tests: [...measured, ...kept].sort((a, b) => byName(a.path, b.path)), wall_ms: complete ? wall_ms : { ...previous.wall_ms, ...wall_ms } };
}

export const joinFailures = () => filesIn("ci-summary", /^failures-.+\.txt$/).map((file) => readFileSync(`ci-summary/${file}`, "utf8")).join("\n");

function history() {
  const data = joinTimings();
  write("ci-results/test-durations.json", data);
  if (process.env.CI_API_V4_URL && !registry(["--upload-file", "ci-results/test-durations.json"])) process.exitCode = 1;
  console.log(`${data.tests.length} timings`);
  const failures = joinFailures();
  if (failures) {
    writeFileSync("ci-summary/failures.txt", failures);
    console.log(`failed:\n${failures.match(/^== .+ FAILED \(.+\)$/gm)?.join("\n")}\nfull output: ci-summary/failures.txt`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, name] = process.argv.slice(2);
  const { default: config } = await import(pathToFileURL(path.resolve(import.meta.dirname, "test-config.mjs")).href);
  if (command === "plan") await plan(config);
  else if (command === "run" && name) await run(config, name);
  else if (command === "history") history();
  else {
    console.error("usage: test-split.mjs <plan|run <group>|history>");
    process.exit(2);
  }
}
