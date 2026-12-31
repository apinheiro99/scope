// src/company-store.ts — company identity store (Taiga SCOPE Story #9 /
// Task #37, ADR-0037). Split out of lib/posting-store.mjs's
// getOrCreateCompany, ported to TypeScript on top of DbDriver.
//
// getOrCreateCompanyTx is the pure, transaction-participating half: it never
// opens its own transaction, only ever runs statements against whatever
// DbDriver (or DbDriver-inside-a-transaction) it is handed. This lets
// src/posting-store.ts call it from INSIDE its own db.transaction() so
// "find-or-create company, then find-or-create posting+source" stays one
// atomic unit — see src/posting-store.ts's getOrCreatePostingSource.
//
// getOrCreateCompany is the plain top-level entry point for callers that
// only need a company row on its own (no posting in the same breath); it
// runs the same statements directly against the DbDriver it is given,
// without wrapping them in a transaction itself (a single INSERT-or-SELECT
// pair doesn't need one — node:postgresql already makes each individual
// statement atomic).
import type { DbDriver } from "./db/driver.ts";
import { extractCompanyName } from "./company-name-extract.ts";

interface CompanyIdRow {
  id: number;
}

/**
 * Finds an existing company by exact name, or inserts a new one. Returns
 * the company id, or null for a blank/whitespace-only name (no row created).
 */
export async function getOrCreateCompany(db: DbDriver, name: string | null | undefined): Promise<number | null> {
  const clean = (name || "").trim();
  if (!clean) return null;

  const existing = await db.query<CompanyIdRow>("SELECT id FROM companies WHERE name = ?", [clean]);
  if (existing.length > 0) return existing[0].id;

  const now = new Date().toISOString();
  const rows = await db.query<CompanyIdRow>(
    "INSERT INTO companies (name, created_at) VALUES (?, ?) RETURNING id",
    [clean, now],
  );
  return rows[0].id;
}

/**
 * Task #662 (PO + GPT 2026-10-14): ATS ingestion often stores the tenant/board slug as the company ("ngc", "boeing"). A verified,
 * structured page of the posting carries the employer's own name; when the stored company is only a slug of the link's host,
 * that name replaces it. In place (same id, every posting of the slug follows); if the proper name already exists, this posting
 * is re-pointed to it instead. No provider table: the evidence is the guard-verified page itself.
 */
export async function canonicalizeCompanyName(
  db: DbDriver,
  posting: { postingId: number; url: string },
  page: { company: string | null; structured: boolean; text?: string | null } | null | undefined,
  isSlugOfHost: (url: string, company: string) => boolean,
): Promise<{ changed: boolean; from?: string; to?: string }> {
  if (!page) return { changed: false };
  const cur = (await db.query<{ id: number; name: string }>(
    "SELECT c.id, c.name FROM postings p JOIN companies c ON c.id = p.company_id WHERE p.id = ?", [posting.postingId]))[0];
  let name = page.structured ? (page.company ?? "").replace(/\s+/g, " ").trim() : "";
  // Some ATS payloads echo the machine slug after the display name (`Elastic elastic`). When both tokens are the same
  // company and the first carries display casing, collapse the echo before falling back to description extraction.
  if (cur) {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const parts = name.split(/\s+/);
    if (parts.length === 2 && norm(parts[0]) === norm(cur.name) && norm(parts[1]) === norm(cur.name) && parts[0] !== parts[0].toLowerCase()) name = parts[0];
    if (name.length < 2 || norm(name) === norm(cur.name) && name === name.toLowerCase()) {
      name = extractCompanyName(page.text, cur.name)?.name ?? name;
    }
  }
  if (name.length < 2 || name.length > 80) return { changed: false };
  // A slug is machine-shaped (lower case, no spaces); a stored name with capitals or spaces was written by a person or a feed.
  if (!cur || cur.name === name || !/^[a-z0-9._-]+$/.test(cur.name) || !isSlugOfHost(posting.url, cur.name)) return { changed: false };
  // Page noise: a leading code ("00002 ..."), or the slug echoed back after the name ("Elastic elastic").
  if (/^\d+\s/.test(name) || name.toLowerCase().split(/\s+/).filter((w) => w === cur.name.toLowerCase()).length > 0 && name.split(/\s+/).length > 1 && name.toLowerCase().endsWith(` ${cur.name.toLowerCase()}`)) return { changed: false };
  // The proper name must not itself be a slug of the host (a page that echoes the tenant adds nothing).
  if (/^[a-z0-9._-]+$/.test(name) && isSlugOfHost(posting.url, name) && name.toLowerCase().replace(/[^a-z0-9]+/g, "") === cur.name.toLowerCase().replace(/[^a-z0-9]+/g, "")) return { changed: false };
  const other = (await db.query<{ id: number }>("SELECT id FROM companies WHERE name = ?", [name]))[0];
  if (other) await db.exec("UPDATE postings SET company_id = ? WHERE id = ?", [other.id, posting.postingId]);
  else await db.exec("UPDATE companies SET name = ? WHERE id = ?", [name, cur.id]);
  return { changed: true, from: cur.name, to: name };
}
