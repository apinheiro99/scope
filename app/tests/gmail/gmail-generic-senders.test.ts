import { test } from "node:test";
import assert from "node:assert/strict";
import { looksJobShaped, recruiterInmailThread } from "../../src/extraction-adapters/gmail-generic.ts";

const THREAD = "https://www.linkedin.com/messaging/thread/2-abc==/";
const MARK = "https://www.linkedin.com/comm/feed/?lipi=urn%3Ali%3Apage%3Aemail_email_hire_inmail_initial";
const FROM = "Jane Doe <inmail-hit-reply@linkedin.com>";

test("a recruiter InMail yields its message thread", () => {
  assert.equal(recruiterInmailThread(FROM, [THREAD, MARK]), THREAD);
});

test("an ordinary message notification or another sender yields nothing", () => {
  assert.equal(recruiterInmailThread(FROM, [THREAD]), null);
  assert.equal(recruiterInmailThread("x@example.com", [THREAD, MARK]), null);
});

test("Dice job pages are job links, its search page is not", () => {
  assert.equal(looksJobShaped("https://www.dice.com/job-detail/0000-1111"), true);
  assert.equal(looksJobShaped("https://www.dice.com/jobs"), false);
});
