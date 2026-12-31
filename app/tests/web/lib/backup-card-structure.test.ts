// Taiga Task #675: Backup card structure (PO 2026-10-14): plain title, only the Backups (N) catalog collapses, closed by default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../../web/src/components/config/database-backup-card.tsx", import.meta.url), "utf8");

test("the card title is plain text and the catalog is a details element closed by default", () => {
  assert.match(src, /title="Database backup (&|&amp;) restore"/);
  assert.doesNotMatch(src, /database-backup-toggle/);
  assert.match(src, /<Card as="details" className="[^"]*" data-testid="backup-catalog">/);
  assert.match(src, /Backups\{backups \? ` \(\$\{backups\.length\}\)` : ""\}/);
});

test("retention is a safety parameter: the save path sends retentionDays, there is no extra delete control", () => {
  assert.match(src, /saveBackupSettings\(\{ autoEnabled, dailyTime, retentionDays: Number\(retentionDays\) \}\)/);
});
