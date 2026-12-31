#!/usr/bin/env node
/**
 * role-profile-manage.mjs — CRUD CLI for scope' N-profile job fit store
 * (PostgreSQL `role_profiles` table (see lib/role-profile-store.mjs)).
 *
 * Usage:
 *   node src/cli/role-profile/manage.mjs list [--all]
 *   node src/cli/role-profile/manage.mjs show <id>
 *   node src/cli/role-profile/manage.mjs create --id <id> --name <name> [--description <text>] --json-body '<json>'
 *   node src/cli/role-profile/manage.mjs update <id> --json-body '<json patch>'
 *   node src/cli/role-profile/manage.mjs deactivate <id>
 *   node src/cli/role-profile/manage.mjs reactivate <id>
 *   node src/cli/role-profile/manage.mjs delete <id> [--force]
 *
 * `--json-body` carries the structured fields (seniority/keywords/thresholds/
 * description) as a JSON object — kept as one flag rather than a pile of
 * bespoke flags per keyword tier, since the shape already matches what
 * createProfile()/updateProfile() accept directly.
 *
 * `delete` refuses when reports/ contains a reference to the profile's id or
 * name unless --force is passed — see hasHistoricalReferences() in the store
 * module. Prefer `deactivate` whenever in doubt.
 */

import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import {
  openStore, closeStore, listProfiles, getProfile, createProfile, updateProfile,
  deactivateProfile, reactivateProfile, deleteProfile, hasHistoricalReferences,
} from '../../../lib/role-profile-store.mjs';

const REPORTS_DIR = `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}reports`;

function readAllReportTexts() {
  if (!existsSync(REPORTS_DIR)) return [];
  return readdirSync(REPORTS_DIR)
    .filter(f => f.endsWith('.md'))
    .map(f => {
      try { return readFileSync(join(REPORTS_DIR, f), 'utf-8'); } catch { return ''; }
    });
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { flags[key] = true; }
      else { flags[key] = next; i++; }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function printProfile(p) {
  console.log(`${p.id}  [${p.status}]  v${p.version}`);
  console.log(`  name: ${p.name}`);
  if (p.description) console.log(`  description: ${p.description}`);
  console.log(`  seniority: ${(p.seniority || []).join(', ') || '(none)'}`);
  console.log(`  keywords.core: ${(p.keywords?.core || []).length}, bonus: ${(p.keywords?.bonus || []).length}, penalty: ${(p.keywords?.penalty || []).length}`);
  console.log(`  created_at: ${p.created_at}  updated_at: ${p.updated_at}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest);

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(`
role-profile-manage.mjs — CRUD for role_profiles (PostgreSQL)

  list [--all]                         list profiles (--all includes inactive)
  show <id>                            show one profile
  create --id <id> --name <name> [--json-body '<json>']
  update <id> --json-body '<json patch>'
  deactivate <id>
  reactivate <id>
  delete <id> [--force]
`);
    process.exit(0);
  }

  const db = await openStore();
  try {
    if (cmd === 'list') {
      const items = await listProfiles(db, { includeInactive: !!flags.all });
      if (items.length === 0) console.log('(no profiles)');
      for (const p of items) printProfile(p);
      return;
    }

    if (cmd === 'show') {
      const id = positional[0];
      const p = await getProfile(db, id);
      if (!p) { console.error(`Fatal: no profile with id "${id}"`); process.exitCode = 1; return; }
      printProfile(p);
      return;
    }

    if (cmd === 'create') {
      const body = flags['json-body'] ? JSON.parse(flags['json-body']) : {};
      const data = { ...body, id: flags.id || body.id, name: flags.name || body.name, description: flags.description || body.description };
      try {
        await createProfile(db, data);
        console.log(`created ${data.id}`);
      } catch (e) {
        console.error(`Fatal: ${e.message}`);
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === 'update') {
      const id = positional[0];
      const patch = flags['json-body'] ? JSON.parse(flags['json-body']) : {};
      try {
        const p = await updateProfile(db, id, patch);
        console.log(`updated ${p.id} (v${p.version})`);
      } catch (e) {
        console.error(`Fatal: ${e.message}`);
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === 'deactivate') {
      const id = positional[0];
      try {
        await deactivateProfile(db, id);
        console.log(`deactivated ${id}`);
      } catch (e) {
        console.error(`Fatal: ${e.message}`);
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === 'reactivate') {
      const id = positional[0];
      try {
        await reactivateProfile(db, id);
        console.log(`reactivated ${id}`);
      } catch (e) {
        console.error(`Fatal: ${e.message}`);
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === 'delete') {
      const id = positional[0];
      const p = await getProfile(db, id);
      if (!p) { console.error(`Fatal: no profile with id "${id}"`); process.exitCode = 1; return; }
      const refs = hasHistoricalReferences(p.id, p.name, readAllReportTexts());
      try {
        await deleteProfile(db, id, { force: !!flags.force, hasHistoricalReferences: refs });
        console.log(`deleted ${id}`);
      } catch (e) {
        console.error(`Fatal: ${e.message}`);
        process.exitCode = 1;
      }
      return;
    }

    console.error(`Fatal: unknown command "${cmd}"`);
    process.exitCode = 1;
  } finally {
    await closeStore(db);
  }
}

main().catch(e => {
  console.error(`Fatal: ${e.message}`);
  process.exit(1);
});
