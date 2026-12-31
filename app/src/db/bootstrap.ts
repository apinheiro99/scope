// PostgreSQL bootstrap and cryptographic seed/post-condition owner.
// The schema itself is deployed from db/postgres/schema.sql before runtime startup.
// Master key / DEK (step 2 and step 5) implement ADR-0034's envelope
// encryption for real (Story #6 / Task #27): the master key is generated
// once and kept on the filesystem outside the project/DB/logs, with
// restrictive permissions (0700 dir, 0600 file); the DEK is generated once,
// wrapped under the master key, and persisted versioned in `dek_registry`.
// A wrong/corrupted master key against an already-persisted DEK aborts the
// bootstrap — it must never silently regenerate and orphan existing
// secrets.
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./driver.ts";
import { CURRENT_SCHEMA_VERSION } from "./seeds.ts";
import { generateKey, wrapDek, unwrapDek } from "../crypto.ts";
import { JOB_KEYS } from "../lib/pipeline-registry.ts";
import { SecretStore } from "../secret-store.ts";

/** Canonical default for the `scheduler_occurrences_retention_days`
 * runtime_settings key (Taiga SCOPE Story #7 / Task #32 correction). This
 * bootstrap module is the schema/seed baseline, so the value it seeds the
 * DB with lives here, exported, rather than in a separate defaults file —
 * `lib/runtime-settings-store.mjs` imports this same export and reuses it
 * ONLY as the non-silent fallback when the DB row is missing/corrupt.
 * Never duplicate this literal elsewhere. */
export const DEFAULT_SCHEDULER_OCCURRENCES_RETENTION_DAYS = 14;

const __dirname = dirname(fileURLToPath(import.meta.url));

/** `SCOPE_DB` is the single canonical env var for the DB path
 * (ADR-0032). `SCOPE_TRACKER_DB` is deprecated and deliberately not
 * read here — this is new-system code, it never gains a legacy alias. */
const DEFAULT_MASTER_KEY_PATH = "data/.master-key";
const DEFAULT_MANIFEST_PATH = join(__dirname, "..", "..", "config", "adapter-manifest.json");

export interface BootstrapPaths {
  dbPath: string;
  masterKeyPath: string;
  manifestPath: string;
}

/** Resolves the overridable paths the bootstrap needs. Both env vars must be
 * overridable (Task #22 requirement) because this same function is what
 * tests use to sandbox a bootstrap against a temp directory. */
export function resolvePaths(overrides: Partial<BootstrapPaths> = {}): BootstrapPaths {
  return {
    dbPath: overrides.dbPath ?? runtimeDatabaseTarget(),
    masterKeyPath: overrides.masterKeyPath ?? process.env.SCOPE_MASTER_KEY_PATH ?? DEFAULT_MASTER_KEY_PATH,
    manifestPath: overrides.manifestPath ?? DEFAULT_MANIFEST_PATH,
  };
}

/** Loads the master key from `masterKeyPath`, creating it (and its parent
 * directory) with restrictive permissions if absent. The directory is
 * 0700, the key file 0600 — enforced with an explicit `chmodSync` after
 * write because `mkdirSync`/`writeFileSync`'s `mode` option is subject to
 * the process umask. On an existing key, both permissions are re-verified
 * on every bootstrap; a loosened permission is a real security regression
 * and must abort rather than be silently accepted. */
export function loadOrCreateMasterKey(masterKeyPath: string): Buffer {
  const dir = dirname(masterKeyPath);
  if (!existsSync(masterKeyPath)) {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    const key = generateKey();
    writeFileSync(masterKeyPath, key);
    chmodSync(masterKeyPath, 0o600);
    return key;
  }

  const dirMode = statSync(dir).mode & 0o777;
  if (dirMode !== 0o700) {
    throw new Error(
      `master key directory ${dir} has permissions ${dirMode.toString(8)}, expected 700`,
    );
  }
  const fileMode = statSync(masterKeyPath).mode & 0o777;
  if (fileMode !== 0o600) {
    throw new Error(
      `master key file ${masterKeyPath} has permissions ${fileMode.toString(8)}, expected 600`,
    );
  }
  return readFileSync(masterKeyPath);
}

interface DekRegistryRow {
  version: number;
  wrapped_dek: Uint8Array;
  iv: Uint8Array;
  auth_tag: Uint8Array;
}

/** Loads the active DEK, unwrapping it with the master key, or generates
 * and persists a new one (version 1) when none exists yet. The unwrapped
 * DEK is returned to the caller only — it is never written back to disk or
 * logged (ADR-0034: in-process memory only). An auth-tag failure on unwrap
 * (wrong/corrupted master key against an already-persisted DEK) aborts
 * bootstrap instead of regenerating, which would silently orphan every
 * secret already encrypted under the lost DEK. */
export async function loadOrCreateDek(
  db: DbDriver,
  masterKey: Buffer,
  masterKeyPath: string,
): Promise<{ dek: Buffer; version: number }> {
  const rows = await db.query<DekRegistryRow>(
    "SELECT version, wrapped_dek, iv, auth_tag FROM dek_registry WHERE active",
  );
  if (rows.length > 0) {
    const row = rows[0];
    let dek: Buffer;
    try {
      dek = unwrapDek(masterKey, {
        ciphertext: Buffer.from(row.wrapped_dek),
        iv: Buffer.from(row.iv),
        authTag: Buffer.from(row.auth_tag),
      });
    } catch (err) {
      throw new Error(
        `failed to unwrap active DEK (version ${row.version}) using the master key at ` +
          `${masterKeyPath}: master key is missing or does not match the persisted DEK ` +
          `(${(err as Error).message})`,
      );
    }
    return { dek, version: row.version };
  }

  const dek = generateKey();
  const wrapped = wrapDek(masterKey, dek);
  await db.exec(
    `INSERT INTO dek_registry (version, wrapped_dek, iv, auth_tag, created_at, active)
     VALUES (1, ?, ?, ?, ?, TRUE)`,
    [wrapped.ciphertext, wrapped.iv, wrapped.authTag, new Date().toISOString()],
  );
  return { dek, version: 1 };
}

interface AdapterManifest {
  counts: { adapter_families: number; adapter_recipes: number };
  adapter_families: Array<{
    id: number;
    name: string;
    description: string;
    requires_browser: boolean;
    recipe_schema_version: number;
    created_at: string;
  }>;
  adapter_recipes: Array<{
    id: number;
    family_id: number;
    name: string;
    config: unknown;
    recipe_schema_version: number;
    provenance: string;
    enabled: boolean;
    created_at: string;
    updated_at: string;
  }>;
}

function loadManifest(manifestPath: string): AdapterManifest {
  return JSON.parse(readFileSync(manifestPath, "utf8")) as AdapterManifest;
}

/** Scheduler jobs that were retired but keep a historical anchor row because scheduler_occurrences references it (migration v66, Task #837). */
export const RETIRED_SCHEDULER_JOB_KEYS = ["retrieval-retry"] as const;

/** Retention (ADR-0032 seed 6.2) and logging (6.3) `runtime_settings` keys.
 * `scheduler_occurrences_retention_days` and `log_retention_days` values
 * come from the audit's closed constraints (09-output.md §6.2). The
 * `scoring_runs_retention_days` / `posting_snapshots_retention_days` seeds
 * were removed by migration v25 (Taiga SCOPE Story #197): no code ever read
 * them; scoring history is bounded by writing only on change and snapshots
 * are kept. The intake payload retention period is seeded by that same
 * migration (`intake_payload_retention_days`), not here.
 * `report_reservation_ttl` mirrors the existing `MAX_SENTINEL_AGE_MS` (4h)
 * constant in `reserve-report-num.mjs`.
 * `scheduler_occurrences_retention_days`'s value comes from this module's
 * own `DEFAULT_SCHEDULER_OCCURRENCES_RETENTION_DAYS` export above — the
 * single canonical default, also imported by `lib/runtime-settings-store.mjs`
 * for its runtime fallback (Task #32 correction), never a second literal. */
const RUNTIME_SETTINGS_SEEDS: Record<string, string> = {
  scheduler_occurrences_retention_days: String(DEFAULT_SCHEDULER_OCCURRENCES_RETENTION_DAYS),
  log_retention_days: "7",
  report_reservation_ttl: "4",
  log_level: "info",
  log_redaction_enabled: "true",
};

async function seedRuntimeSettings(db: DbDriver): Promise<void> {
  const ts = new Date().toISOString();
  for (const [key, value] of Object.entries(RUNTIME_SETTINGS_SEEDS)) {
    await db.exec(
      `INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO NOTHING`,
      [key, value, ts],
    );
  }
}

/** Adapter families/recipes (ADR-0032 seed 6.5) from the versioned manifest
 * Task #19 extracted. Original ids are preserved (Task #19's hand-off left
 * that decision to this Task) so `adapter_recipes.family_id`
 * references stay meaningful without a remap step; idempotency is by id,
 * never by name, since recipe names are not unique across the schema.
 * `config` (a parsed object in the manifest) is re-stringified into
 * `config_json`, the TEXT column the schema declares — Task #19 flagged
 * this conversion explicitly. */
async function seedAdapterManifest(db: DbDriver, manifest: AdapterManifest): Promise<void> {
  for (const family of manifest.adapter_families) {
    await db.exec(
      `INSERT INTO adapter_families
         (id, name, description, requires_browser, recipe_schema_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [
        family.id,
        family.name,
        family.description,
        family.requires_browser,
        family.recipe_schema_version,
        family.created_at,
      ],
    );
  }
  for (const recipe of manifest.adapter_recipes) {
    await db.exec(
      `INSERT INTO adapter_recipes
         (id, family_id, name, config_json, recipe_schema_version,
          provenance, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [
        recipe.id,
        recipe.family_id,
        recipe.name,
        JSON.stringify(recipe.config),
        recipe.recipe_schema_version,
        recipe.provenance,
        recipe.enabled,
        recipe.created_at,
        recipe.updated_at,
      ],
    );
  }
}

async function runSeeds(db: DbDriver, manifest: AdapterManifest): Promise<void> {
  await seedRuntimeSettings(db);
  await seedAdapterManifest(db, manifest);
}

export class BootstrapPostConditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootstrapPostConditionError";
  }
}

/** Post-conditions (ADR-0032 step 7): integrity, referential integrity,
 * schema version, and mandatory-seed presence. Any single failure throws —
 * the caller never receives a driver for a half-initialized database. */
export async function verifyPostConditions(db: DbDriver, manifest: AdapterManifest): Promise<void> {
  const [{ n: invalidForeignKeys }] = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND NOT convalidated",
  );
  if (Number(invalidForeignKeys) !== 0) {
    throw new BootstrapPostConditionError(`found ${invalidForeignKeys} unvalidated foreign key(s)`);
  }

  const expectedVersion = CURRENT_SCHEMA_VERSION;
  const [{ version: actualVersion }] = await db.query<{ version: number }>(
    "SELECT COALESCE(MAX(version), 0) AS version FROM db_migrations",
  );
  if (actualVersion !== expectedVersion) {
    throw new BootstrapPostConditionError(
      `schema version mismatch: expected ${expectedVersion}, got ${actualVersion}`,
    );
  }

  // Active-vs-retired scheduler rows (Task #837, migration v66). The ACTIVE set must be exactly the registry jobs; db/postgres/schema.sql seeds them
  // with their default schedules. A retired job may leave ONE well-formed
  // historical anchor (scheduler_occurrences keeps its history through the foreign key): no schedule, no runtime-control module, history present.
  // Anything else is rejected; the count is never loosened.
  const jobRows = await db.query<{ job_key: string; poll_interval_minutes: number | null; daily_time: string | null; active_window_start: string | null; active_window_end: string | null; timezone: string | null; expected_duration_ms: number | null }>(
    "SELECT job_key, poll_interval_minutes, daily_time, active_window_start, active_window_end, timezone, expected_duration_ms FROM scheduler_jobs ORDER BY job_key",
  );
  const retiredKeys: readonly string[] = RETIRED_SCHEDULER_JOB_KEYS;
  const activeKeys = jobRows.filter((r) => !retiredKeys.includes(r.job_key)).map((r) => r.job_key);
  const registryKeys = [...JOB_KEYS].sort();
  if (JSON.stringify([...activeKeys].sort()) !== JSON.stringify(registryKeys)) {
    throw new BootstrapPostConditionError(
      `expected exactly the ${registryKeys.length} active scheduler_jobs rows (${registryKeys.join(", ")}), found ${activeKeys.length} (${activeKeys.join(", ")})`,
    );
  }
  for (const anchor of jobRows.filter((r) => retiredKeys.includes(r.job_key))) {
    const [{ n: history }] = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM scheduler_occurrences WHERE job_key = ?", [anchor.job_key]);
    const [{ n: modules }] = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM runtime_modules WHERE module_key = ? OR host_module_key = ?", [anchor.job_key, anchor.job_key]);
    const scheduled = anchor.poll_interval_minutes !== null || anchor.daily_time !== null || anchor.active_window_start !== null || anchor.active_window_end !== null || anchor.timezone !== null || anchor.expected_duration_ms !== null;
    if (scheduled || modules > 0 || history === 0) {
      throw new BootstrapPostConditionError(
        `retired scheduler '${anchor.job_key}' is not a well-formed historical anchor (scheduled=${scheduled}, runtime modules=${modules}, history rows=${history})`,
      );
    }
  }
  const settingsRows = await db.query<{ key: string }>(
    `SELECT key FROM runtime_settings WHERE key IN (${Object.keys(RUNTIME_SETTINGS_SEEDS)
      .map(() => "?")
      .join(",")})`,
    Object.keys(RUNTIME_SETTINGS_SEEDS),
  );
  const presentKeys = new Set(settingsRows.map((r) => r.key));
  const missingKeys = Object.keys(RUNTIME_SETTINGS_SEEDS).filter((k) => !presentKeys.has(k));
  if (missingKeys.length > 0) {
    throw new BootstrapPostConditionError(
      `missing mandatory runtime_settings keys: ${missingKeys.join(", ")}`,
    );
  }

  const [{ n: familyCount }] = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM adapter_families",
  );
  const [{ n: recipeCount }] = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM adapter_recipes",
  );
  if (familyCount !== manifest.counts.adapter_families) {
    throw new BootstrapPostConditionError(
      `expected ${manifest.counts.adapter_families} adapter_families rows, found ${familyCount}`,
    );
  }
  if (recipeCount !== manifest.counts.adapter_recipes) {
    throw new BootstrapPostConditionError(
      `expected ${manifest.counts.adapter_recipes} adapter_recipes rows, found ${recipeCount}`,
    );
  }

  const [{ n: dekCount }] = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM dek_registry WHERE active",
  );
  if (dekCount !== 1) {
    throw new BootstrapPostConditionError(`expected exactly 1 active DEK, found ${dekCount}`);
  }
}

export interface BootstrapResult {
  db: DbDriver;
  secretStore: SecretStore;
}

/**
 * Runs the full ADR-0032/ADR-0034 bootstrap order against `paths.dbPath`:
 * resolve paths -> master key -> open/create db -> migrations -> DEK ->
 * mandatory seeds -> post-conditions. Idempotent — safe to call repeatedly
 * against the same file; seeds only insert what is missing and never
 * overwrite an existing value, the master key is loaded (not regenerated)
 * once it exists, and the same active DEK is unwrapped rather than
 * replaced. Throws (never returns a driver) if any post-condition fails,
 * or if the master key cannot unwrap an already-persisted DEK, so a
 * half-initialized or undecryptable system never starts. The returned
 * `secretStore` is constructed with the unwrapped DEK and its
 * `dek_registry.version` — callers get a ready-to-use `SecretStore` without
 * ever handling the DEK themselves.
 */
export async function bootstrap(overrides: Partial<BootstrapPaths> = {}): Promise<BootstrapResult> {
  const paths = resolvePaths(overrides);
  const masterKey = loadOrCreateMasterKey(paths.masterKeyPath);

  const db = new DbDriver(paths.dbPath);
  try {
    const { dek, version } = await loadOrCreateDek(db, masterKey, paths.masterKeyPath);
    const manifest = loadManifest(paths.manifestPath);
    await runSeeds(db, manifest);
    await verifyPostConditions(db, manifest);
    const secretStore = new SecretStore(db, dek, version);
    return { db, secretStore };
  } catch (err) {
    await db.close();
    throw err;
  }
}

