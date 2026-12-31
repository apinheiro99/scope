// src/gmail-access.ts — what the stored Gmail token allows, for Health and Config. Only the permission leaves
// this module, never the token.
import type { DbDriver } from "./db/driver.ts";
import { SCOPES } from "./gmail-oauth.ts";
import { readSecretUpdatedAtAsync } from "./secret-store.ts";
import { bootstrapLiveSecrets } from "./secrets-live-bootstrap.ts";

/** `organize`: reads mail and files it in the Scope folder. `unknown`: a token is stored but could not be read. */
export type GmailPermission = "none" | "read" | "organize" | "unknown";

export interface GmailAccess {
  /** When the token was last written; null when there is none. */
  updatedAt: string | null;
  permission: GmailPermission;
}

/** Health polls this often, and decrypting opens its own connection: the answer is kept until the token changes. */
let lastRead: GmailAccess | null = null;

async function storedPermission(): Promise<GmailPermission> {
  try {
    const { db, secretStore } = await bootstrapLiveSecrets();
    try {
      const token = JSON.parse((await secretStore.getSecret("gmail", "token")) ?? "{}") as { scopes?: string[] };
      return SCOPES.every((s) => token.scopes?.includes(s)) ? "organize" : "read";
    } finally {
      await db.close();
    }
  } catch {
    return "unknown"; // Health must still answer when the secret store is what is broken.
  }
}

export async function readGmailAccess(db: DbDriver): Promise<GmailAccess> {
  const updatedAt = await readSecretUpdatedAtAsync(db, "gmail", "token");
  if (updatedAt === null) return { updatedAt, permission: "none" };
  if (lastRead?.updatedAt === updatedAt) return lastRead;
  const access: GmailAccess = { updatedAt, permission: await storedPermission() };
  lastRead = access.permission === "unknown" ? null : access;
  return access;
}
