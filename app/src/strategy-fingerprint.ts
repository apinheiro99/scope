// src/strategy-fingerprint.ts — Taiga SCOPE Task #893: the ONE canonical fingerprint of a declarative Strategy spec (pure; used by the catalog, the Strategy history and migration v75).
import { createHash } from "node:crypto";

const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
  : v;

/** Hex sha256 of the key-sorted canonical JSON of a spec (no ids, no timestamps). */
export const specFingerprint = (specJson: string): string => createHash("sha256").update(JSON.stringify(canon(JSON.parse(specJson)))).digest("hex");
