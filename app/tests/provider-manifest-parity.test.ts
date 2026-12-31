import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HIREHIVE_RECIPE } from '../providers/hirehive.mjs';
import { TALEEZ_RECIPE } from '../providers/taleez.mjs';
import { pass, fail } from './helpers.mjs';
const check = (ok: boolean, what: string) => ok ? pass(what) : fail(what);

const manifest = JSON.parse(readFileSync(join(process.cwd(), 'config', 'adapter-manifest.json'), 'utf8')) as { adapter_recipes: Array<{ name: string; config: unknown }> };
const byName = new Map(manifest.adapter_recipes.map((r) => [r.name, r.config]));
check(JSON.stringify(byName.get('hirehive-pilot')) === JSON.stringify(HIREHIVE_RECIPE), 'HireHive thin binding matches the versioned manifest recipe byte-for-JSON');
check(JSON.stringify(byName.get('taleez-pilot')) === JSON.stringify(TALEEZ_RECIPE), 'Taleez thin binding matches the versioned manifest recipe byte-for-JSON');
