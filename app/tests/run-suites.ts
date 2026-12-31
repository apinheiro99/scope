#!/usr/bin/env node

/** Standalone SCOPE suite runner. Database-owning tests use isolated PostgreSQL namespaces. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { pass, fail, run, lastRunFailure, finish, ROOT, NODE } from "./helpers.mjs";
import { flagValue, hasFlag } from "../lib/cli-flags.mjs";
import { snapshotEnv, guardEnv } from "./env-guard.ts";
import { TESTS_DIR } from "./support/canonical-layout.ts";
import { dropTestRunSchemas } from "../src/db/driver.ts";
import { requireTestDatabaseUrl } from "./support/database-target.ts";
import { discoverTests, selectShard } from "./support/suite-discovery.ts";

export async function runDiscovered(
  filter: string | null = null,
  shard: { index: number; total: number } | null = null,
): Promise<void> {
  let files = discoverTests(TESTS_DIR);
  if (filter) {
    const norm = (path: string) => path.slice(TESTS_DIR.length + 1).replace(/\\/g, "/");
    const exact = files.filter((file) => norm(file) === filter);
    files = exact.length ? exact : files.filter((file) => norm(file).includes(filter));
  }
  if (shard) files = selectShard(files, shard.index, shard.total);
  if (files.length === 0) {
    const shardText = shard ? ` --shard ${shard.index}/${shard.total}` : "";
    console.log(`  ❌ no test files matched${filter ? ` --only "${filter}"` : ""}${shardText} under tests/`);
    process.exit(1);
  }

  const testBase = requireTestDatabaseUrl().url;
  // STD-0004: discovered suites and every child they spawn must never inherit the operational DB target.
  delete process.env.SCOPE_DATABASE_URL;
  const runId = randomUUID();
  process.env.SCOPE_TEST_RUN_ID = runId;
  for (const file of files) {
    const rel = file.slice(ROOT.length + 1);
    const src = readFileSync(file, "utf8");
    const runnerKeys = ["SCOPE_DB"] as const;
    const runnerEnvBefore = Object.fromEntries(runnerKeys.map((key) => [key, process.env[key]]));
    const namespace = `test:suite:${rel.replace(/[^A-Za-z0-9_.-]+/g, "_")}`;
    process.env.SCOPE_DB = namespace;
    const envBefore = snapshotEnv();
    const restoreRunnerEnv = () => {
      for (const key of runnerKeys) {
        const before = runnerEnvBefore[key];
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
      }
    };
    const checkEnvRestored = async () => {
      const leak = guardEnv(rel, envBefore);
      if (leak) fail(leak);
      restoreRunnerEnv();
      await dropTestRunSchemas(testBase, runId);
    };

    if (/\bprocess\.exit\s*\(/.test(src)) {
      fail(`${rel} calls process.exit() — discovered suites must return normally`);
      restoreRunnerEnv();
      continue;
    }

    if (/@scope-test-runner\s+isolated/.test(src)) {
      const wrapper = `${ROOT}/tests/support/run-isolated-suite.mjs`;
      const out = run(NODE, [wrapper, file]);
      if (out === null) {
        const detail = lastRunFailure();
        fail(`${rel} — isolated suite failed (exit ${detail?.status ?? "?"})`);
        for (const line of (detail?.stderr || detail?.stdout || "").split("\n").filter(Boolean).slice(-12)) {
          console.log(`      ${line}`);
        }
      } else {
        pass(`${rel} — isolated suite passed`);
      }
      await checkEnvRestored();
      continue;
    }

    if (/from ['"]node:test['"]/.test(src)) {
      const out = run(NODE, ["--test", file]);
      if (out === null) {
        const detail = lastRunFailure();
        fail(`${rel} — node:test suite failed (exit ${detail?.status ?? "?"})`);
        for (const line of (detail?.stderr || detail?.stdout || "").split("\n").filter(Boolean).slice(-12)) {
          console.log(`      ${line}`);
        }
      } else {
        const count = (out.match(/^(?:#|ℹ) pass (\d+)/m) ?? [])[1];
        pass(`${rel} — node:test suite passed${count ? ` (${count} tests)` : ""}`);
      }
      await checkEnvRestored();
      continue;
    }

    if (/\bfinish\s*\(\s*\)/.test(src)) {
      fail(`${rel} calls finish() — only the top-level runner may finish`);
      restoreRunnerEnv();
      continue;
    }

    try {
      await import(pathToFileURL(file).href);
    } catch (error: any) {
      fail(`${rel} — suite threw and was contained (${error?.code ?? error?.name ?? "Error"}): ${error?.message ?? error}`);
      for (const line of String(error?.stack ?? "").split("\n").slice(1, 4)) {
        if (line.trim()) console.log(`      ${line.trim()}`);
      }
    }
    await checkEnvRestored();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const only = hasFlag(process.argv, "--only") ? (flagValue(process.argv, "--only") ?? "") : null;
  if (only !== null && (only === "" || only.startsWith("--"))) {
    console.log('  ❌ --only requires a path substring, e.g. --only providers/themuse');
    process.exit(1);
  }

  const shardRaw = hasFlag(process.argv, "--shard") ? (flagValue(process.argv, "--shard") ?? "") : null;
  let shard: { index: number; total: number } | null = null;
  if (shardRaw !== null) {
    const match = /^(\d+)\/(\d+)$/.exec(shardRaw);
    const index = Number(match?.[1]);
    const total = Number(match?.[2]);
    if (!match || !Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
      console.log("  ❌ --shard requires N/TOTAL with 1 <= N <= TOTAL");
      process.exit(1);
    }
    shard = { index, total };
  }

  console.log(`\n🧪 SCOPE suite runner${only ? ` (--only ${only})` : ""}${shard ? ` (--shard ${shard.index}/${shard.total})` : ""}\n`);
  await runDiscovered(only, shard);
  finish();
}
