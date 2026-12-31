import { test } from "node:test";
import assert from "node:assert/strict";
import { extractPageFields } from "../src/retrieval-page-fields.ts";
import { verifyRetrievedContent } from "../src/posting-identity-guard.ts";

const html = (extra: object) => `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", title: "Engineer", description: "Build things", ...extra })}</script>`;

test("JSON-LD dates and location are read", () => {
  const page = extractPageFields(html({ datePosted: "2026-05-02T10:00:00Z", validThrough: "2099-01-01", jobLocation: [{ address: { addressLocality: "Austin", addressRegion: "TX", addressCountry: { name: "US" } } }] }));
  assert.equal(page.postedAt, "2026-05-02");
  assert.equal(page.validThrough, "2099-01-01");
  assert.equal(page.location, "Austin, TX, US");
});

test("absent or unparseable fields stay null", () => {
  const page = extractPageFields(html({ datePosted: "soon" }));
  assert.deepEqual([page.postedAt, page.validThrough, page.location], [null, null, null]);
});

test("a past validThrough is proven expiry; a future one is not", () => {
  const url = "https://boards.example.com/jobs/engineer";
  const judge = (validThrough: string) =>
    verifyRetrievedContent({ url, title: "Engineer", company: "Acme" }, { retrievalUrl: url, finalUrl: url, httpStatus: 200, page: extractPageFields(html({ validThrough })) });
  assert.equal(judge("2020-01-01").evidence.reasons[0], "expired_valid_through");
  assert.notEqual(judge("2099-01-01").evidence.reasons[0], "expired_valid_through");
});
