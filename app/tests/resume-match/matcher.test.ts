import test from "node:test";
import assert from "node:assert/strict";
import { ResumeMatcher } from "../../src/resume-match/matcher.ts";

const RESUME = "# Jane Example\n**Senior Backend Engineer**\n## Skills\nPython, FastAPI, PostgreSQL, Docker, distributed systems, observability";
const HOME = { city: "Springfield", country: "United States" };
const matcher = new ResumeMatcher(RESUME, HOME);
const posting = (title: string, description: string, location: string | null = "Remote, US") => ({ title, description, location });

test("a posting fully covered by the resume is a 100% match", () => {
  const result = matcher.match(posting("Senior Backend Engineer", "Requirements:\n- Python\n- PostgreSQL\n- Docker\n- Observability"));
  assert.equal(result.percent, 100);
  assert.deepEqual(result.explanation.missing, []);
});

test("missing requirements lower the percentage and are named", () => {
  const result = matcher.match(posting("Senior Backend Engineer", "Requirements:\n- Python\n- Kafka\n- Rust\n- Docker"));
  assert.ok(result.percent! > 50 && result.percent! < 100, String(result.percent));
  assert.deepEqual(result.explanation.missing.map((r) => r.name).sort(), ["Kafka", "Rust"]);
});

test("a preferred gap costs less than a required gap", () => {
  const required = matcher.match(posting("Backend Engineer", "Requirements:\n- Python\n- Docker\n- Observability\n- Kafka")).percent!;
  const preferred = matcher.match(posting("Backend Engineer", "Requirements:\n- Python\n- Docker\n- Observability\nNice to have:\n- Kafka")).percent!;
  assert.ok(preferred > required);
});

test("one of several alternatives satisfies the requirement", () => {
  const result = matcher.match(posting("Backend Engineer", "Requirements:\n- Python, Java or Rust\n- Docker\n- PostgreSQL\n- Observability"));
  assert.deepEqual(result.explanation.missing, []);
});

test("a specific skill proves the general one, not the reverse", () => {
  assert.ok(matcher.match(posting("Backend Engineer", "SQL\nDocker\nPython")).explanation.matched.some((r) => r.name === "SQL"));
  assert.ok(new ResumeMatcher("SQL", HOME).match(posting("X", "PostgreSQL")).explanation.missing.some((r) => r.name === "PostgreSQL"));
});

test("too little information gives no number", () => {
  const result = matcher.match(posting("Senior Backend Engineer", "Join our friendly team."));
  assert.equal(result.status, "not_enough_data");
  assert.equal(result.percent, null);
});

test("what the posting does not state is left out instead of counted as zero", () => {
  const result = matcher.match(posting("Backend Engineer", "Requirements:\n- Python\n- PostgreSQL\n- Docker\n- Observability", null));
  assert.equal(result.explanation.fits.location, null);
  assert.equal(result.explanation.fits.seniority, null);
  assert.equal(result.percent, 100);
});

test("another profession, a higher level and another country each lower the match", () => {
  const text = "Requirements:\n- Python\n- PostgreSQL\n- Docker\n- Observability";
  const base = matcher.match(posting("Senior Backend Engineer", text)).percent!;
  assert.ok(matcher.match(posting("Senior Account Executive", text)).percent! < base);
  assert.ok(matcher.match(posting("Principal Backend Engineer", text)).percent! < base);
  assert.ok(matcher.match(posting("Senior Backend Engineer", text, "Remote, Germany")).percent! < base);
});

test("benefits are not requirements", () => {
  const result = matcher.match(posting("Backend Engineer", "Requirements:\n- Python\n- PostgreSQL\n- Docker\n- Observability\nBenefits:\n- Kubernetes conference budget"));
  assert.ok(!result.explanation.missing.some((r) => r.name === "Kubernetes"));
});
