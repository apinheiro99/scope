#!/usr/bin/env node
/**
 * One-time, per-installation setup of the Gmail OAuth client (Taiga Story #43, ADR-0042).
 *
 *   npm run gmail:oauth-setup -- client < client_secret_....json   # store the Google "Desktop app" client
 *   npm run gmail:oauth-setup -- status                            # what is configured (never prints a secret)
 *
 * The client JSON is stored exactly as Google issues it, in SecretStore
 * (scope=gmail, key=oauth-client). Renewing the Gmail access is NOT done here: it is
 * the "Renew email access" action in the SCOPE Health page.
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseClientConfig, OAUTH_CLIENT_SECRET_SCOPE, OAUTH_CLIENT_ENTRY, REDIRECT_URI } from "./gmail-oauth.ts";

export interface SecretReader {
  getSecret(scope: string, key: string): Promise<string | null>;
}
export interface SecretWriter {
  putSecret(scope: string, key: string, value: string): Promise<unknown>;
}

/** Validates the client JSON and stores it. Returns a non-secret summary. */
export async function importClient(raw: string, store: SecretWriter): Promise<string> {
  const client = parseClientConfig(raw); // throws OAuthFlowError("client_not_configured") with a plain message
  await store.putSecret(OAUTH_CLIENT_SECRET_SCOPE, OAUTH_CLIENT_ENTRY, raw.trim());
  return `stored the Google OAuth client (id ...${client.client_id.slice(-24)}) in SecretStore`;
}

/** Non-secret description of what this installation has configured. */
export async function describeStatus(store: SecretReader): Promise<string[]> {
  const lines: string[] = [];
  const rawClient = await store.getSecret(OAUTH_CLIENT_SECRET_SCOPE, OAUTH_CLIENT_ENTRY);
  if (!rawClient) {
    lines.push("OAuth client: NOT configured - run `npm run gmail:oauth-setup -- client < <client json from Google Cloud>`");
  } else {
    try {
      const c = parseClientConfig(rawClient);
      lines.push(`OAuth client: configured (Desktop app, id ...${c.client_id.slice(-24)}), redirect ${REDIRECT_URI}`);
    } catch (e) {
      lines.push(`OAuth client: stored but unusable - ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const rawToken = await store.getSecret("gmail", "token");
  if (!rawToken) {
    lines.push("Gmail access: no token stored - use Renew email access in SCOPE Health");
  } else {
    try {
      const t = JSON.parse(rawToken);
      lines.push(`Gmail access: token stored (refresh token ${t.refresh_token ? "present" : "MISSING"}, access token expiry ${t.expiry ?? "unknown"})`);
    } catch {
      lines.push("Gmail access: a token is stored but unreadable");
    }
  }
  return lines;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd !== "client" && cmd !== "status") {
    console.error("usage: gmail-oauth-setup.ts client < client.json | status");
    return 1;
  }
  const { bootstrapLiveSecrets } = await import("./secrets-live-bootstrap.ts");
  const { db, secretStore } = await bootstrapLiveSecrets();
  try {
    if (cmd === "client") {
      const raw = await readStdin();
      if (!raw.trim()) {
        console.error("the client JSON is read from stdin, e.g. npm run gmail:oauth-setup -- client < client_secret.json");
        return 1;
      }
      console.log(await importClient(raw, secretStore));
      return 0;
    }
    for (const line of await describeStatus(secretStore)) console.log(line);
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    await db.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) main().then((code) => process.exit(code));
