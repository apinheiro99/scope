// PostgreSQL-backed CRUD store for role_profiles.
import { DbDriver, runtimeDatabaseTarget } from '../src/db/driver.ts';
import { systemClock } from './clock-port.mjs';

const ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const nowIso = (clock = systemClock) => clock.nowIso();

export function isValidProfileId(id) {
  return typeof id === 'string' && id.length > 0 && ID_PATTERN.test(id);
}

export async function openStore(target = runtimeDatabaseTarget()) {
  return new DbDriver(target);
}

export async function closeStore(db) {
  await db.close();
}

function rowToProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    status: row.status,
    seniority: JSON.parse(row.seniority_json || '[]'),
    keywords: {
      core: JSON.parse(row.keywords_core_json || '[]'),
      bonus: JSON.parse(row.keywords_bonus_json || '[]'),
      penalty: JSON.parse(row.keywords_penalty_json || '[]'),
    },
    thresholds: row.thresholds_json ? JSON.parse(row.thresholds_json) : undefined,
    version: Number(row.version),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listProfiles(db, { includeInactive = false } = {}) {
  const sql = includeInactive
    ? 'SELECT * FROM role_profiles ORDER BY id'
    : "SELECT * FROM role_profiles WHERE status = 'active' ORDER BY id";
  return (await db.query(sql)).map(rowToProfile);
}

export async function getProfile(db, id) {
  return rowToProfile((await db.query('SELECT * FROM role_profiles WHERE id = ?', [id]))[0]);
}

async function writeHistorySnapshot(db, profile, clock = systemClock) {
  await db.exec(
    'INSERT INTO role_profiles_history (profile_id, version, snapshot_json, changed_at) VALUES (?, ?, ?, ?)',
    [profile.id, profile.version, JSON.stringify(profile), nowIso(clock)],
  );
}

export async function createProfile(db, data, clock = systemClock) {
  if (!data || typeof data !== 'object') throw new Error('createProfile: data is required');
  const { id, name } = data;
  if (!isValidProfileId(id)) throw new Error(`createProfile: invalid id "${id}" — must be lowercase and slug-like`);
  if (!name || typeof name !== 'string') throw new Error('createProfile: name is required');
  if (await getProfile(db, id)) throw new Error(`createProfile: id "${id}" already exists`);
  const ts = nowIso(clock);
  await db.exec(
    `INSERT INTO role_profiles
      (id,name,description,status,seniority_json,keywords_core_json,keywords_bonus_json,keywords_penalty_json,thresholds_json,version,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      id, name, data.description || '', 'active',
      JSON.stringify(Array.isArray(data.seniority) ? data.seniority : []),
      JSON.stringify(Array.isArray(data.keywords?.core) ? data.keywords.core : []),
      JSON.stringify(Array.isArray(data.keywords?.bonus) ? data.keywords.bonus : []),
      JSON.stringify(Array.isArray(data.keywords?.penalty) ? data.keywords.penalty : []),
      data.thresholds && typeof data.thresholds === 'object' ? JSON.stringify(data.thresholds) : null,
      1, ts, ts,
    ],
  );
  return getProfile(db, id);
}

const IMMUTABLE_FIELDS = new Set(['id', 'created_at', 'version']);

export async function updateProfile(db, id, patch, clock = systemClock) {
  return db.transaction(async (tx) => {
    const current = await getProfile(tx, id);
    if (!current) throw new Error(`updateProfile: no profile with id "${id}"`);
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'id') && patch.id !== id) {
      throw new Error('updateProfile: id is immutable — create a new profile instead');
    }
    await writeHistorySnapshot(tx, current, clock);
    const next = { ...current, ...patch };
    for (const key of IMMUTABLE_FIELDS) next[key] = current[key];
    next.version = current.version + 1;
    next.updated_at = nowIso(clock);
    await tx.exec(
      `UPDATE role_profiles SET name=?,description=?,status=?,seniority_json=?,keywords_core_json=?,
       keywords_bonus_json=?,keywords_penalty_json=?,thresholds_json=?,version=?,updated_at=? WHERE id=?`,
      [
        next.name, next.description || '', next.status,
        JSON.stringify(next.seniority || []), JSON.stringify(next.keywords?.core || []),
        JSON.stringify(next.keywords?.bonus || []), JSON.stringify(next.keywords?.penalty || []),
        next.thresholds ? JSON.stringify(next.thresholds) : null, next.version, next.updated_at, next.id,
      ],
    );
    return getProfile(tx, id);
  });
}

export async function deactivateProfile(db, id) { return updateProfile(db, id, { status: 'inactive' }); }
export const archiveProfile = deactivateProfile;
export async function reactivateProfile(db, id) { return updateProfile(db, id, { status: 'active' }); }

export async function deleteProfile(db, id, { force = false, hasHistoricalReferences = false } = {}) {
  const profile = await getProfile(db, id);
  if (!profile) throw new Error(`deleteProfile: no profile with id "${id}"`);
  if (hasHistoricalReferences && !force) {
    throw new Error(`deleteProfile: "${id}" has historical references — deactivate it or pass force`);
  }
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM role_profiles_history WHERE profile_id = ?', [id]);
    await tx.exec('DELETE FROM role_profiles WHERE id = ?', [id]);
  });
}

export function hasHistoricalReferences(id, name, texts = []) {
  const needleId = String(id || '').toLowerCase();
  const needleName = String(name || '').toLowerCase();
  return texts.some((text) => {
    const t = String(text || '').toLowerCase();
    return (needleId && t.includes(needleId)) || (needleName && t.includes(needleName));
  });
}

export async function toEngineProfiles(db, opts = {}) {
  return (await listProfiles(db, opts)).map((profile) => ({
    id: profile.id,
    name: profile.name,
    seniority: profile.seniority,
    keywords: profile.keywords,
    ...(profile.thresholds ? { thresholds: profile.thresholds } : {}),
  }));
}
