import type { DbDriver } from "./db/driver.ts";

export const GMAIL_FILING_SCHEMA_VERSION = 81;

/**
 * v81: what was filed in Gmail, under which label, and for which version of the queue item.
 * A null label means the message no longer exists in the mailbox. Idempotent.
 */
export async function ensureGmailFilingSchema(db: DbDriver, now: string = new Date().toISOString()): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.exec(
      `CREATE TABLE IF NOT EXISTS gmail_filed_messages (
         message_id      TEXT PRIMARY KEY,
         label           TEXT,
         item_updated_at TIMESTAMPTZ NOT NULL,
         filed_at        TIMESTAMPTZ NOT NULL
       )`,
    );
    await tx.exec(
      "INSERT INTO db_migrations(version, name, applied_at) VALUES (?, 'gmail_filed_messages', ?) ON CONFLICT(version) DO NOTHING",
      [GMAIL_FILING_SCHEMA_VERSION, now],
    );
  });
}
