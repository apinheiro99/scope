// search-filters.ts — the one owner of changing what portals.yml searches for: the title keywords and the allowed locations.
// Every other setting of the file is kept, and the previous file is backed up.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { ActionError } from "../lib/action-error.ts";
import { atomicWriteWithBackup, privatePath } from "../lib/private-file.ts";

const EXAMPLE = path.resolve(import.meta.dirname, "../../templates/portals.example.yml");
const MAX_ROLES = 24;

type YamlObject = Record<string, unknown>;
const isObject = (v: unknown): v is YamlObject => !!v && typeof v === "object" && !Array.isArray(v);
const words = (list: readonly string[]): string[] => list.map((w) => w.trim()).filter(Boolean);

function load(file: string): YamlObject {
  try {
    const parsed = yaml.load(readFileSync(file, "utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    throw new ActionError(409, "portals.yml exists but is not valid YAML — refusing to overwrite it.");
  }
}

export function updateSearchFilters(filters: { roles: string[]; location?: string[] }) {
  const roles = words(filters.roles).slice(0, MAX_ROLES);
  if (roles.length === 0) throw new ActionError(400, "no roles");
  const file = privatePath("portals.yml");
  const doc = load(existsSync(file) ? file : EXAMPLE);
  doc.title_filter = { ...(isObject(doc.title_filter) ? doc.title_filter : {}), positive: roles };
  const location = words(filters.location ?? []);
  if (location.length) doc.location_filter = { ...(isObject(doc.location_filter) ? doc.location_filter : {}), allow: location };
  atomicWriteWithBackup(file, yaml.dump(doc, { lineWidth: 100, noRefs: true }));
  return { roles: roles.length };
}
