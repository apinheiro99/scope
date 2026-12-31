// The resumes API against a disposable database and a temporary cv.md.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dropTestSchema } from "../../src/db/driver.ts";

const folder = mkdtempSync(path.join(tmpdir(), "resumes-api-"));
const file = path.join(folder, "cv.md");
process.env.SCOPE_DB = path.join(folder, "scope-test.db");
const { buildServer } = await import("../../src/observability-api/server.ts");
const { getDriver } = await import("../../src/observability-api/db.ts");
const { ensureResumeMatchSchema } = await import("../../src/resume-match/migration.ts");

let rankingRequests = 0;
const app = buildServer({ resumes: { file, requestRanking: () => { rankingRequests++; } } });
const call = async (method: "GET" | "POST" | "PATCH", url: string, payload?: object) => {
  const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  return { code: res.statusCode, ...res.json() };
};

before(() => writeFileSync(file, "# First resume"));
after(async () => {
  await app.close();
  await dropTestSchema(process.env.SCOPE_TEST_DATABASE_URL!, process.env.SCOPE_DB!);
  rmSync(folder, { recursive: true });
});

test("the existing cv.md becomes the first resume, active", async () => {
  assert.equal((await call("POST", "/resumes/sync")).data.content, "# First resume");
  const { data } = await call("GET", "/resumes");
  assert.deepEqual(data.resumes.map((r: any) => [r.name, r.version, r.active]), [["Main resume", 1, true]]);
  assert.equal(rankingRequests, 1);
});

test("activating another resume moves the single active flag and rewrites cv.md", async () => {
  const created = await call("POST", "/resumes", { name: "Research", content: "# Research resume" });
  assert.equal(readFileSync(file, "utf8"), "# First resume");
  await call("POST", `/resumes/${created.data.id}/activate`);
  assert.equal(readFileSync(file, "utf8"), "# Research resume");
  const { data } = await call("GET", "/resumes");
  assert.deepEqual(data.resumes.filter((r: any) => r.active).map((r: any) => r.name), ["Research"]);
});

test("an edit made directly to cv.md becomes a new version of the active resume", async () => {
  writeFileSync(file, "# Research resume, edited");
  const { data } = await call("POST", "/resumes/sync");
  assert.deepEqual([data.name, data.version, data.content], ["Research", 2, "# Research resume, edited"]);
});

test("a cv.md left behind by an interrupted switch is corrected, not saved into the wrong resume", async () => {
  writeFileSync(file, "# First resume");
  const { data } = await call("POST", "/resumes/sync");
  assert.deepEqual([data.name, data.version], ["Research", 2]);
  assert.equal(readFileSync(file, "utf8"), "# Research resume, edited");
});

test("saving the same content keeps the version", async () => {
  const { data } = await call("GET", "/resumes");
  const active = data.resumes.find((r: any) => r.active);
  assert.equal((await call("PATCH", `/resumes/${active.id}`, { content: "# Research resume, edited" })).data.version, 2);
});

test("the active resume cannot be archived, by the API or in the database", async () => {
  const active = (await call("GET", "/resumes")).data.resumes.find((r: any) => r.active);
  assert.equal((await call("PATCH", `/resumes/${active.id}`, { archived: true })).code, 409);
  await assert.rejects(getDriver().exec("UPDATE resumes SET archived = TRUE WHERE id = ?", [active.id]));
  await assert.rejects(getDriver().exec("INSERT INTO active_resume (resume_id) VALUES (?)", [active.id]));
});

test("invalid input is refused with a reason", async () => {
  assert.equal((await call("POST", "/resumes", { name: " ", content: "x" })).code, 400);
  assert.equal((await call("POST", "/resumes", { name: "research", content: "x" })).code, 409);
  assert.equal((await call("POST", "/resumes", { name: "Empty", content: " " })).code, 400);
  assert.equal((await call("GET", "/resumes/9999")).code, 404);
});

test("the migration can run on a database that already has the tables", async () => {
  await ensureResumeMatchSchema(getDriver());
});
