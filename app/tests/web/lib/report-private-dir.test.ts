import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findReportFile } from "../../../web/src/lib/scope.ts";

test("a report in the private folder opens when the checkout is somewhere else", () => {
  // Given a report in the private folder and a checkout without any report
  const root = mkdtempSync(join(tmpdir(), "co-root-"));
  const home = mkdtempSync(join(tmpdir(), "co-private-"));
  mkdirSync(join(home, "reports"));
  writeFileSync(join(home, "reports", "010-acme-2026-07-01.md"), "# Report\n");
  const before = { root: process.env.SCOPE_APP_ROOT, home: process.env.SCOPE_PRIVATE_DIR };
  process.env.SCOPE_APP_ROOT = root;
  process.env.SCOPE_PRIVATE_DIR = home;
  try {
    // When the report is looked up, Then the private file is found
    assert.equal(findReportFile("10"), join(home, "reports", "010-acme-2026-07-01.md"));
  } finally {
    for (const [key, value] of [["SCOPE_APP_ROOT", before.root], ["SCOPE_PRIVATE_DIR", before.home]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
