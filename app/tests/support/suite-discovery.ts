import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CORE_EXCLUDED_DIRS, TESTS_DIR } from './canonical-layout.ts';

export function discoverTests(dir: string = TESTS_DIR): string[] {
  const out: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === TESTS_DIR && CORE_EXCLUDED_DIRS.includes(entry.name)) continue;
      out.push(...discoverTests(full));
    } else if (entry.name.endsWith('.test.mjs') || entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function selectShard<T>(items: T[], index: number, total: number): T[] {
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`invalid shard ${index}/${total}`);
  }
  return items.filter((_, itemIndex) => itemIndex % total === index - 1);
}
