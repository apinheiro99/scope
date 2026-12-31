#!/usr/bin/env tsx
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DbDriver, runtimeDatabaseTarget } from '../src/db/driver.ts';
import { exportRuntimeStrategy, serializeRuntimeStrategyExport } from '../src/runtime-strategy-export.ts';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? null : null;
}

const provider = arg('--provider') ?? process.argv[2] ?? '';
const out = arg('--out');
if (!provider || provider.startsWith('--')) {
  console.error('usage: tsx scripts/export-runtime-strategy.ts --provider <lane> [--out <file>]');
  process.exitCode = 2;
} else {
  const db = new DbDriver(runtimeDatabaseTarget());
  try {
    const payload = serializeRuntimeStrategyExport(await exportRuntimeStrategy(db, provider));
    if (out) {
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, payload, 'utf8');
      console.log(out);
    } else process.stdout.write(payload);
  } finally {
    await db.close();
  }
}
