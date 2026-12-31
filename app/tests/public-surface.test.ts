import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const CHECKER = resolve(import.meta.dirname, "../../tools/ci/public-surface.ts");

/** Categories the checker reports for a one-line tracked file. */
function scan(line: string, file = "sample.txt"): string[] {
  const repo = mkdtempSync(join(tmpdir(), "public-surface-"));
  try {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), line);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-f", file], { cwd: repo });
    const { stderr } = spawnSync("node", [CHECKER], { cwd: repo, encoding: "utf8" });
    return [...stderr.matchAll(/:\d+ ([a-z-]+)$/gm)].map((match) => match[1]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

// Joined at run time so this file does not trip the checker itself.
const join_ = (...parts: string[]) => parts.join("");

test("still reports real-looking secrets, lab addresses and lab hosts", () => {
  for (const line of [
    join_("API_", "KEY=a8f3k2m9q1z7x4"),
    join_("DB_PASS", "WORD=hunter_two_horse"),
    join_("password: 'S3cr3t", "-value!'"),
    join_("TOK", "EN=https://user:pw123456@host.example.com"),
  ]) assert.deepEqual(scan(line), ["secret-assignment"], line);
  assert.deepEqual(scan(join_("192.168.", "1.200")), ["private-network-address"]);
  assert.deepEqual(scan(join_("https://gitlab-01.", "lab")), ["private-hostname"]);
});

test("ignores placeholders, code, file names and documentation addresses", () => {
  for (const line of [
    "GEMINI_API_KEY=your_gemini_api_key_here",
    "maxTokens = DEFAULT_MAX_TOKENS,",
    "promptTokens = parseTokenValue(raw)",
    "const token = `run-${Date.now()}`;",
    "settings.local.json metadata.google.internal example-box.local",
    "10.0.0.1 192.168.0.50 192.168.1.1",
  ]) assert.deepEqual(scan(line), [], line);
});
