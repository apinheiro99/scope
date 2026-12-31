// store.ts — the one owner of reading and changing config/profile.yml from the API: contact, target roles, compensation and the
// follow-up cadence. Writes merge into the file and keep a backup; a file that exists but cannot be parsed is never overwritten.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { ActionError } from "../lib/action-error.ts";
import { atomicWriteWithBackup, privatePath } from "../lib/private-file.ts";
import { DEFAULT_CADENCE } from "../followup/cadence.ts";

type YamlObject = Record<string, unknown>;

export type ProfilePatch = {
  name?: string;
  email?: string;
  location?: string;
  roles?: string[];
  compMin?: number;
  compMax?: number;
  currency?: string;
  remote?: string;
};

export const CADENCE_KEYS = [
  "applied_first_days",
  "applied_subsequent_days",
  "applied_max_followups",
  "responded_initial_days",
  "responded_subsequent_days",
  "interview_thankyou_days",
] as const;
export type CadenceKey = (typeof CADENCE_KEYS)[number];
type CadenceValues = Partial<Record<CadenceKey, number>>;

const MAX_ROLES = 6;
const EXAMPLE_PROFILE = path.resolve(import.meta.dirname, "../../config/profile.example.yml");
const profileFile = (): string => privatePath("config", "profile.yml");

const isObject = (v: unknown): v is YamlObject => !!v && typeof v === "object" && !Array.isArray(v);

function parseYaml(file: string): YamlObject {
  const parsed = yaml.load(readFileSync(file, "utf8"));
  return isObject(parsed) ? parsed : {};
}

/** The stored profile, or null when the person has none yet. */
function loadProfile(): YamlObject | null {
  if (!existsSync(profileFile())) return null;
  try {
    return parseYaml(profileFile());
  } catch {
    throw new ActionError(409, "config/profile.yml exists but is not valid YAML — refusing to overwrite it.");
  }
}

/** Objects merge key by key; arrays and scalars are replaced. */
function deepMerge(base: unknown, changes: YamlObject): YamlObject {
  const merged: YamlObject = isObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(changes)) merged[key] = isObject(value) ? deepMerge(merged[key], value) : value;
  return merged;
}

function mergeIntoProfile(changes: YamlObject): { profile: YamlObject; seeded: boolean } {
  const stored = loadProfile();
  const profile = deepMerge(stored ?? parseYaml(EXAMPLE_PROFILE), changes);
  atomicWriteWithBackup(profileFile(), yaml.dump(profile, { lineWidth: 100, noRefs: true }));
  return { profile, seeded: stored === null };
}

function toProfileFields(patch: ProfilePatch): YamlObject {
  const candidate: YamlObject = {
    ...(patch.name ? { full_name: patch.name } : {}),
    ...(patch.email ? { email: patch.email } : {}),
    ...(patch.location ? { location: patch.location } : {}),
  };
  const compensation: YamlObject = {
    ...(patch.compMin && patch.compMax ? { target_range: `${patch.compMin}-${patch.compMax}` } : {}),
    ...(patch.currency ? { currency: patch.currency } : {}),
    ...(patch.remote ? { location_flexibility: patch.remote } : {}),
  };
  return {
    ...(Object.keys(candidate).length ? { candidate } : {}),
    ...(patch.roles?.length ? { target_roles: { primary: patch.roles.slice(0, MAX_ROLES) } } : {}),
    ...(Object.keys(compensation).length ? { compensation } : {}),
  };
}

export function readProfile(): YamlObject | null {
  return loadProfile();
}

export function updateProfile(patch: ProfilePatch): { seeded: boolean } {
  const changes = toProfileFields(patch);
  if (Object.keys(changes).length === 0) throw new ActionError(400, "nothing to write");
  return { seeded: mergeIntoProfile(changes).seeded };
}

/** The cadence module names its values without the `_days` suffix the profile uses. */
const cadenceDefaults = (): CadenceValues =>
  Object.fromEntries(CADENCE_KEYS.map((key) => [key, DEFAULT_CADENCE[key.replace(/_days$/, "") as keyof typeof DEFAULT_CADENCE]]));

function storedCadence(): CadenceValues {
  const stored = loadProfile()?.followup_cadence;
  if (!isObject(stored)) return {};
  return Object.fromEntries(
    CADENCE_KEYS.map((key) => [key, Number.parseInt(String(stored[key]), 10)] as const).filter(([, days]) => Number.isInteger(days) && days >= 0),
  );
}

export function readCadenceSettings() {
  const [defaults, overrides] = [cadenceDefaults(), storedCadence()];
  return { defaults, defaultsAvailable: true, overrides, effective: { ...defaults, ...overrides } };
}

export function updateCadenceSettings(changes: CadenceValues): { followup_cadence: unknown } {
  if (Object.keys(changes).length === 0) throw new ActionError(400, "nothing to write");
  return { followup_cadence: mergeIntoProfile({ followup_cadence: changes }).profile.followup_cadence };
}
