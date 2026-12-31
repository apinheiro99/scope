#!/usr/bin/env node
/**
 * npm postinstall hook. Downloads the Chromium browser Playwright needs for
 * PDF generation / liveness checks / scraping.
 *
 * MUST NOT fail `npm install` on a host without root: `--with-deps` shells
 * out to `sudo apt-get install` for Chromium's system shared libraries
 * (libnspr4, libnss3, ...), and on a rootless dev host (no passwordless
 * sudo) that hangs on a password prompt or exits 1 — which used to abort
 * the ENTIRE `npm install`, not just the browser download. That is exactly
 * backwards: a missing/incomplete Chromium is already handled gracefully
 * everywhere it's used (existsSync(chromium.executablePath()) checks in
 * test-all.mjs, docs/ARCHITECTURE.md#operations-and-runtime's `./scope` path for hosts that can't install
 * Playwright directly) — it should never block getting a working `node_modules`.
 *
 * Behavior:
 *   - root (or sudo -n works)  -> install chromium + system deps
 *   - non-root                -> install the chromium binary only (no apt,
 *                                 no sudo prompt); if that also fails
 *                                 (offline, etc.) warn and exit 0 anyway.
 */
import { execSync } from "node:child_process";

function run(cmd) {
  execSync(cmd, { stdio: "inherit" });
}

function hasPasswordlessSudo() {
  try {
    execSync("sudo -n true", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

try {
  if (isRoot || hasPasswordlessSudo()) {
    run("npx playwright install chromium --with-deps");
  } else {
    console.log(
      "[postinstall] No root/passwordless sudo — installing the Chromium binary only " +
        "(skipping --with-deps system libraries). Playwright-dependent features may need " +
        "`./scope` (Docker, see docs/ARCHITECTURE.md#operations-and-runtime) on this host, or run " +
        "`sudo npx playwright install --with-deps chromium` yourself if you get root later.",
    );
    run("npx playwright install chromium");
  }
} catch (e) {
  console.warn(
    `[postinstall] Playwright/Chromium install did not complete (${e.message}). ` +
      "This is non-fatal — npm install continues. Playwright-dependent tests/features " +
      "will report themselves as skipped until this is resolved (see docs/ARCHITECTURE.md#operations-and-runtime for the " +
      "`./scope` Docker path, which bundles every required system library).",
  );
}
