import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read=(p:string)=>readFileSync(new URL(`../../../web/src/${p}`,import.meta.url),"utf8");
const backup=read("components/config/database-backup-card.tsx");
const logs=read("components/config/system-settings-card.tsx");
const consoleSrc=read("components/onboarding/console/console.tsx");

test("backup and logging have separate UI owners",()=>{
  assert.doesNotMatch(backup,/fetchSystemSettings|saveLogRetentionDays|logRetentionDays|Log retention/);
  assert.match(logs,/Log retention \(days\)/);
  assert.match(logs,/saveLogRetentionDays/);
  assert.match(logs,/useAutosave/);
  assert.match(logs,/title="Logs"/);
});

test("onboarding KPI cards explicitly name queue, runnable work and workers",()=>{
  assert.match(consoleSrc,/>Queue \{queue\}</);
  assert.match(consoleSrc,/Runnable \{runnable\} · Workers \{workers\}/);
});

test("retries and expired jobs are a setting of the Onboarding screen, not of Config",()=>{
  assert.match(consoleSrc,/<ScreenSettings[^\n]*<RetrievalRetryCard \/>/);
  assert.doesNotMatch(read("components/config-form.tsx"),/RetrievalRetryCard/);
});
