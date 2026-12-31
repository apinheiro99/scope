import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyResolution, resolveCanonical } from "../src/link-resolution.ts";
import { canonicalizePostingUrl, jobIdentity } from "../src/posting-identity.ts";

test("a URL that names its posting is resolved without a request", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("no request expected"); });
  const urls = [
    "https://www.linkedin.com/comm/jobs/view/4441921996",
    "https://www.glassdoor.com/partner/jobListing.htm?pos=101&jobListingId=1010270480815",
    "https://www.jobleads.com/us/job/senior-backend-engineer--e28f8b05b5fb0659220f518ae4ca881a4",
  ];
  for (const url of urls) {
    const [finalUrl, status] = await resolveCanonical(url, 100);
    assert.equal(finalUrl, url);
    assert.equal(classifyResolution(finalUrl, status), "resolved");
    assert.equal(canonicalizePostingUrl(finalUrl), url);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("other URLs are still requested", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  for (const url of ["https://www.linkedin.com/comm/jobs/alerts", "https://www.glassdoor.com/Job/x-SRCH_IL.0,8.htm?ja=1", "https://example.com/jobs/1"]) {
    await resolveCanonical(url, 100);
  }
  assert.equal(fetchMock.mock.callCount(), 3);
});

test("two e-mail links of one Glassdoor listing share the job identity", () => {
  const a = jobIdentity("https://www.glassdoor.com/partner/jobListing.htm?pos=1&guid=a&jobListingId=10102&cb=1");
  const b = jobIdentity("https://www.glassdoor.com/partner/jobListing.htm?pos=9&guid=b&jobListingId=10102&cb=2");
  assert.equal(a?.key, "glassdoor:10102");
  assert.equal(b?.key, a?.key);
});
