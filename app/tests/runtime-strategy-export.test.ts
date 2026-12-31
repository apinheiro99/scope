import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbDriver } from '../src/db/driver.ts';
import { exportRuntimeStrategy, serializeRuntimeStrategyExport } from '../src/runtime-strategy-export.ts';
import { pass, fail, rmSync } from './helpers.mjs';
const check = (ok: boolean, what: string) => ok ? pass(what) : fail(what);

const dir = mkdtempSync(join(tmpdir(), 'scope-strategy-export-'));
try {
  const db = new DbDriver(join(dir, 'x.db'));
  const now = '2026-12-01T23:50:00.000Z';
  const spec = { schemaVersion: 1, provider: 'jobs.example.org', steps: [{ op: 'extract', field: 'title', jsonPath: '$.title' }] };
  await db.query("INSERT INTO provider_recipes (provider, board, version, status, spec_json, schema_version, created_by, validated_at, promoted_by, created_at, updated_at) VALUES (?, '', 3, 'active', ?, 1, 'test', ?, 'test', ?, ?)", ['jobs.example.org', JSON.stringify(spec), now, now, now]);
  const out = await exportRuntimeStrategy(db, 'jobs.example.org');
  check(out.provider === 'jobs.example.org' && out.runtimeRecipeVersion === 3 && JSON.stringify(out.spec) === JSON.stringify(spec), 'active runtime lane Strategy exports as deterministic reviewable data');
  check(serializeRuntimeStrategyExport(out).endsWith('\n') && serializeRuntimeStrategyExport(out).includes('scope.runtime-strategy-export.v1'), 'export format is stable JSON with an explicit schema id');
  let missing = false;
  try { await exportRuntimeStrategy(db, 'missing.example.org'); } catch (e) { missing = String(e).includes('no active lane strategy'); }
  check(missing, 'export fails closed when no active runtime Strategy exists');
  await db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
