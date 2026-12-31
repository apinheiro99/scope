#!/usr/bin/env node
// src/staging-seed.ts — fills an empty database with invented postings, companies, email items, applications and resume matches, so that
// staging can be used and tested like the real system. Nothing here comes from a person or a real company: names are made up and
// every link is under example.com. The same run always writes the same data, and a second run changes nothing.
// It refuses a database that holds postings it did not create.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as yaml from "js-yaml";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { enqueueIntakeItem } from "./intake-queue-store.ts";
import { getLiveness, recordLivenessEvent } from "./liveness-store.ts";
import { releasePosting } from "./onboarding-eligibility-store.ts";
import { readCandidateLocation, runRanking } from "./opportunity-ranking.ts";
import { enrichPosting } from "./posting-enrichment.ts";
import type { CandidateLocation } from "./resume-match/location.ts";
import { resumeFilePath, syncResumeFile } from "./resume-match/resume-file.ts";
import { ResumeStore } from "./resume-match/resume-store.ts";
import { resolveRetry } from "./retrieval-retry-store.ts";
import { appendScanHistoryRowsAsync, type ScanHistoryRow } from "./scan-run-store.ts";

export const MOCK_HOST = "jobs.example.com";
const POSTINGS = 60;
const EMAILS = 12;
const COMPANIES = ["Northwind Labs", "Bluefin Systems", "Quartz Analytics", "Maple Robotics", "Harbor Data", "Juniper Cloudworks"];
const ROLES = [
  { title: "Senior Backend Engineer", skills: "Python, FastAPI, PostgreSQL, TimescaleDB, distributed systems, observability and low-latency APIs" },
  { title: "Staff Research Engineer", skills: "GPU, CUDA, high performance computing, numerical methods, prototyping and applied research" },
  { title: "Platform Engineer", skills: "Kubernetes, Docker, CI/CD, reliability, infrastructure automation and data ingestion" },
  { title: "Frontend Developer", skills: "pure frontend work with CSS and design systems, no backend" },
  { title: "Data Engineer", skills: "ETL, PostgreSQL, real-time pipelines, concurrency and data ingestion" },
];
const LOCATIONS = ["Remote, United States", "Boston, MA", "New York, NY", "Austin, TX"];
const APPLICATION_STATUSES = ["Evaluated", "Applied", "Interview", "Rejected"];
const DAY_MS = 86_400_000;

const pick = <T>(list: readonly T[], n: number): T => list[n % list.length];
const mockUrl = (n: number) => `https://${MOCK_HOST}/postings/${1000 + n}`;

/** Deterministic but for the calendar: dates are counted back from `today`, so the inbox never ages out. */
export async function seedStaging(db: DbDriver, today: Date, location: CandidateLocation): Promise<{ postings: number; emails: number }> {
  const [{ n: foreign }] = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM postings p WHERE NOT EXISTS (SELECT 1 FROM posting_sources s WHERE s.posting_id = p.id AND s.canonical_url LIKE ?)",
    [`https://${MOCK_HOST}/%`],
  );
  if (Number(foreign) > 0) throw new Error(`refused: the database holds ${foreign} posting(s) that are not mock data`);

  const day = (n: number) => new Date(today.getTime() - n * DAY_MS).toISOString().slice(0, 10);
  const postingIds: number[] = [];
  const history: ScanHistoryRow[] = []; // what Today's fresh matches are read from
  const known = new Set((await db.query<{ url: string }>("SELECT url FROM scan_history")).map((row) => row.url));
  for (let n = 0; n < POSTINGS; n++) {
    const role = pick(ROLES, n);
    const company = pick(COMPANIES, n);
    const location = pick(LOCATIONS, n);
    const description = `${company} is hiring a ${role.title}. You will work with ${role.skills}. This is a mock posting.`;
    const result = await enrichPosting(db, {
      origin: "ats", url: mockUrl(n), provider: "greenhouse-api", sourceJobId: String(1000 + n), company,
      title: `${role.title} ${n + 1}`, location, description, postedAt: day(n % 20),
      snapshot: { contentType: "text/plain", sourceMethod: "mock", payload: description, captureStatus: "success" },
    });
    if (result.postingId === null) throw new Error(`mock posting ${n} was not stored: ${result.outcome}`);
    postingIds.push(result.postingId);
    // Refresh the synthetic calendar without changing posting identities.
    await db.exec("UPDATE postings SET posted_at = ? WHERE id = ?", [day(n % 20), result.postingId]);
    if (known.has(mockUrl(n))) {
      await db.exec("UPDATE scan_history SET first_seen = ?, posted_at = ? WHERE url = ?", [day(n % 20), day(n % 20), mockUrl(n)]);
    }
    if (!known.has(mockUrl(n))) history.push({ url: mockUrl(n), first_seen: day(n % 20), posted_at: day(n % 20), portal: "greenhouse", company, title: `${role.title} ${n + 1}`, location, status: "added" });
    // A new posting is held and queued for retrieval, and listed only after its link was read. A mock link has nothing to
    // read: the posting leaves both here, recorded as live, so nothing is ever requested for it.
    await releasePosting(db, result.postingId);
    await resolveRetry(db, result.postingId);
    if ((await getLiveness(db, result.postingId)) === null) {
      await recordLivenessEvent(db, { postingId: result.postingId, result: "active", code: "retrieval_verified", reason: "mock posting" });
    }
  }

  await appendScanHistoryRowsAsync(db, history);

  for (let n = 0; n < EMAILS; n++) {
    const company = pick(COMPANIES, n);
    await enqueueIntakeItem(db, {
      sourceKind: "email", originRef: `mock-email-${n}`, providerHint: "example.com", collector: "staging-seed@1", contentType: "text/plain",
      originTimestamp: `${day(n)}T12:00:00.000Z`, payload: `${pick(ROLES, n).title} at ${company}: ${mockUrl(n)}`,
    });
  }

  for (const [n, status] of APPLICATION_STATUSES.entries()) {
    await db.exec(
      `INSERT INTO applications (id, pos, date, company, role, score, status, notes, location, url)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Mock application', ?, ?) ON CONFLICT (id) DO NOTHING`,
      [n + 1, n + 1, day(n), pick(COMPANIES, n), pick(ROLES, n).title, `${(4.5 - n * 0.5).toFixed(1)}/5`, status, pick(LOCATIONS, n), mockUrl(n)],
    );
  }

  await runRanking(db, location);
  return { postings: new Set(postingIds).size, emails: EMAILS };
}

/** The invented owner of the staging instance; a file that already exists is kept. */
function writeMockOwner(dir: string): string {
  const files: Record<string, string> = {
    "config/profile.yml": yaml.dump({
      candidate: { full_name: "Robin Example", email: "robin@example.com", location: "Boston, MA" },
      location: { city: "Boston", country: "United States" },
      target_roles: { primary: ["Senior Backend Engineer", "Staff Research Engineer"] },
    }),
    "cv.md": "# Robin Example\n\nBackend and research engineer. Python, PostgreSQL, distributed systems.\n",
    "portals.yml": yaml.dump({ title_filter: { positive: ["Engineer"], negative: [] }, tracked_companies: [] }),
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    if (existsSync(file)) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return join(dir, "config/profile.yml");
}

if (import.meta.main) {
  const dir = process.env.SCOPE_PRIVATE_DIR;
  if (!dir) throw new Error("SCOPE_PRIVATE_DIR is required");
  const db = new DbDriver(runtimeDatabaseTarget());
  try {
    const profile = writeMockOwner(dir);
    await syncResumeFile(new ResumeStore(db), resumeFilePath()); // the mock cv.md becomes the active resume
    const seeded = await seedStaging(db, new Date(), readCandidateLocation(profile));
    console.log(`staging data ready: ${seeded.postings} postings, ${seeded.emails} email items`);
  } finally {
    await db.close();
  }
}
