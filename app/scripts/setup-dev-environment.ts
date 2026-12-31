#!/usr/bin/env node
/**
 * Post-clone / post-container-recreate bootstrap for SCOPE.
 *
 * Answers: "I recreated the container — what do I run to get SCOPE fully
 * operational again?" Everything OS/baseline (Debian packages, docker,
 * the NFS /scope mount, the supported agent CLIs, timezone, users) lives in
 * the Incus cloud-init provisioning file (/scope/incus_scope.yaml on the
 * Incus host — outside this repo, since it provisions the container itself,
 * not the project inside it). Everything below is project-specific, changes
 * with the codebase, and is deliberately a Node script rather than a .sh
 * file (no executable-bit dependency, no shell needed).
 *
 * Usage: node scripts/setup-dev-environment.mjs
 *
 * Idempotent — safe to re-run any time (fresh clone, container restart,
 * dependency drift, "why is X missing" troubleshooting).
 */
import { execSync } from "node:child_process";
import path from "node:path";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function sh(cmd, opts = {}) {
  console.log(`$ ${cmd}`);
  return execSync(cmd, { stdio: "inherit", cwd: APP_ROOT, ...opts });
}

// 1. npm dependencies -------------------------------------------------------
section("npm install");
sh("npm install --no-audit --no-fund");

// 2. Playwright/Chromium — best effort ---------------------------------------
// This host has no passwordless root, so `playwright install-deps` (apt-get
// of libnspr4/libnss3/etc.) cannot run here. Downloading the Chromium binary
// without those shared libraries produces a browser that LAUNCHES but
// immediately dies (missing .so), which is worse than not installing it —
// tests correctly detect "no usable browser" only when the executable is
// absent, so we deliberately do NOT install it on a rootless host.
//
// This is a deliberate, documented trade-off, not an oversight: the
// project's Dockerfile (mcr.microsoft.com/playwright image) already bundles
// every Chromium system dependency, and docs/ARCHITECTURE.md#operations-and-runtime's `./scope` wrapper is the
// supported path for anything Playwright-dependent (PDF generation,
// liveness checks, scan-interamt.ts, archive-posting.ts render) when the
// host itself cannot install those libraries. If you DO have root on this
// host: `sudo npx playwright install --with-deps chromium` and re-run.
section("Playwright/Chromium");
if (process.getuid && process.getuid() === 0) {
  sh("npx playwright install --with-deps chromium");
} else {
  console.log(
    "Skipping Chromium system-dependency install (no root here). " +
      "Playwright-dependent features run via `./scope` (Docker) instead — see docs/ARCHITECTURE.md#operations-and-runtime. " +
      "If this host does have root, run: sudo npx playwright install --with-deps chromium",
  );
}

// 2a. Poppler (pdftotext) — required by the visual ATS gate (tests/visual/cv-visual.spec.ts) --------
// The OS layer owns it (poppler-utils in /scope/incus_scope.yaml). This step verifies the contract and fails the
// setup loudly when it is absent, so a missing dependency is never hidden behind a skipped or passing test.
section("Poppler (pdftotext)");
const hasPdftotext = () => {
  try {
    execSync("pdftotext -v", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
if (!hasPdftotext() && process.getuid && process.getuid() === 0) {
  sh("apt-get install -y poppler-utils");
}
if (hasPdftotext()) {
  console.log("pdftotext available.");
} else {
  console.error(
    "ERROR: pdftotext (poppler-utils) is missing — the visual ATS gate cannot run. " +
      "Install it: sudo apt-get install -y poppler-utils (or recreate the container from incus_scope.yaml).",
  );
  process.exitCode = 1;
}

// 2b. Playwright Firefox + WebKit for the retrieval ladder (ADR-0060) — user space, best effort ----
// Unlike Chromium above, these two never need root here: Firefox runs from its own bundle and WebKit's Debian libraries are
// fetched with `apt-get download` into a user-cache sysroot. A failure leaves the stage `unavailable` (the ladder skips it).
section("Playwright Firefox + WebKit (retrieval ladder)");
try {
  sh(`node ${path.join("scripts", "provision-webkit-userspace.ts")}`);
} catch (e) {
  console.warn(`WARN: Firefox/WebKit provisioning did not complete (${(e as Error).message}) — run scripts/provision-webkit-userspace.ts manually; the ladder reports those stages unavailable.`);
}

// 3. Gmail Intake scheduler — persistent, supervised, survives restarts -----
section("Gmail Intake scheduler (systemd --user unit)");
try {
  sh(`node ${path.join("scripts", "setup-gmail-scheduler.mjs")}`);
} catch (e) {
  console.warn(`WARN: gmail scheduler install failed (${e.message}) — run scripts/setup-gmail-scheduler.mjs manually.`);
}

// 4. Canonical PostgreSQL state — role_profiles and future
//    identity-bearing/mutable state (see src/db/driver.ts + db/postgres/schema.sql,
//    ADR-0006).
//    the one-time seed of the two built-in role profiles — idempotent, so a
//    fresh clone or a container recreate both just work with no manual step.
section("PostgreSQL schema + seed");
sh("node scripts/init-scope-db.mjs");

// 5. Health check -------------------------------------------------------------
section("src/cli/doctor.ts");
sh("node src/cli/doctor.ts --json");

console.log(
  "\nDone. SCOPE should be operational: npm run test:core (focused, see docs/ARCHITECTURE.md#test-architecture) / node scripts/validation/verify-pipeline.mjs. " +
    "Gmail OAuth token still needs a human (7-day expiry in 'Testing' publish status) — " +
    "use Renew email access in SCOPE Health if the scheduler logs auth errors (one-time Google client setup: docs/ARCHITECTURE.md#operations-and-runtime).",
);
