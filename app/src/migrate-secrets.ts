#!/usr/bin/env node
/**
 * src/migrate-secrets.ts — one-off migration of a plaintext credential file
 * into the encrypted `SecretStore` (Taiga SCOPE Story #6 / Task #28,
 * ADR-0034). Read-only against the source files: does NOT delete or modify
 * them — per the Task's Do Not, originals stay on disk until a real Gmail
 * intake cycle has proven the encrypted path works.
 *
 * `scope`/`key` convention (Task #28's call — pure naming, no product
 * impact): `scope` is the provider/component name, `key` is a stable field
 * name within it. A whole JSON credential file migrates as ONE secret whose
 * plaintext is the file's raw JSON text, keyed by a name describing its
 * role (not the filename) — so a consumer does one `getSecret` + one
 * `JSON.parse`, matching how it already reads the file today.
 *
 * Usage:
 *   npm run secrets:migrate -- gmail
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapLiveSecrets } from "./secrets-live-bootstrap.ts";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function migrateGmail(): Promise<void> {
  const credentialsFile = path.join(APP_ROOT, ".secrets", "gmail", "credentials.json");
  const tokenFile = path.join(APP_ROOT, ".secrets", "gmail", "token.json");

  const credentialsJson = readFileSync(credentialsFile, "utf-8");
  const tokenJson = readFileSync(tokenFile, "utf-8");

  // Validate JSON shape before writing — never migrate garbage.
  JSON.parse(credentialsJson);
  JSON.parse(tokenJson);

  const { db, secretStore } = await bootstrapLiveSecrets();
  try {
    await secretStore.putSecret("gmail", "credentials", credentialsJson);
    await secretStore.putSecret("gmail", "token", tokenJson);

    const roundTrippedCreds = await secretStore.getSecret("gmail", "credentials");
    const roundTrippedToken = await secretStore.getSecret("gmail", "token");
    if (roundTrippedCreds !== credentialsJson || roundTrippedToken !== tokenJson) {
      throw new Error("post-write round-trip mismatch — aborting, originals left untouched");
    }
    console.log("[migrate-secrets] gmail/credentials and gmail/token migrated to SecretStore (round-trip verified)");
  } finally {
    await db.close();
  }
}

async function main(): Promise<number> {
  const [, , cmd] = process.argv;
  if (cmd === "gmail") {
    await migrateGmail();
    return 0;
  }
  console.error("usage: migrate-secrets.ts gmail");
  return 1;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  main().then((code) => process.exit(code));
}
