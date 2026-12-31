// Run: node --test tests/web/source-contracts/brand-assets-provenance.test.ts
// Task #735 (Story #719): approved branding references are versioned outside public assets with Taiga SHA1s, production derivatives map to
// an explicit source, and the shared chrome is the ONLY consumer of the approved wordmark and circuit art.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const WEB = join(import.meta.dirname, "..", "..", "..", "web");
const REF = join(WEB, "design-references", "onboarding-observability");
const SRC = join(WEB, "src");
const manifest = JSON.parse(readFileSync(join(REF, "manifest.json"), "utf8"));
const sha1 = (p: string) => createHash("sha1").update(readFileSync(p)).digest("hex");
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const src = walk(SRC).filter((f) => /\.(tsx?|css)$/.test(f));
const png = (p: string) => { const b = readFileSync(p); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

test("manifest lists attachments 7-13 and 23 and each stored reference matches its Taiga SHA1 and size", () => {
  assert.deepEqual(manifest.references.map((r: { attachmentId: number }) => r.attachmentId), [7, 8, 9, 10, 11, 12, 13, 23]);
  for (const r of manifest.references) {
    const p = join(REF, r.file);
    assert.ok(existsSync(p), r.file);
    assert.equal(sha1(p), r.sha1, `${r.file} bytes must equal the Taiga attachment`);
    assert.equal(statSync(p).size, r.bytes);
    assert.deepEqual(png(p), { w: r.width, h: r.height });
  }
});

test("references live outside public runtime assets", () => {
  assert.ok(relative(join(WEB, "public"), REF).startsWith(".."), "references must not sit under public/");
  assert.ok(!existsSync(join(WEB, "public", "design-references")));
});

test("each production asset maps to an explicit approved source with verified hash and dimensions", () => {
  const ids = new Set(manifest.references.map((r: { attachmentId: number }) => r.attachmentId));
  for (const a of manifest.productionAssets) {
    const p = join(WEB, "..", "..", a.file);
    assert.ok(existsSync(p), a.file);
    assert.equal(sha1(p), a.sha1, a.file);
    if (a.sourceAttachmentId !== null) {
      assert.ok(ids.has(a.sourceAttachmentId), `${a.file} must point at a listed reference`);
      assert.deepEqual(png(p), { w: a.width, h: a.height });
    }
  }
  const wordmark = manifest.productionAssets.find((a: { file: string }) => a.file.endsWith("scope-wordmark-approved.png"));
  const source = manifest.references.find((r: { attachmentId: number }) => r.attachmentId === 7);
  assert.equal(wordmark.width / wordmark.height, source.width / source.height, "same aspect: no shell geometry change");
});

test("the shared topbar is the single consumer of the approved wordmark; no route-local copy", () => {
  const users = src.filter((f) => readFileSync(f, "utf8").includes("scope-wordmark-approved"));
  assert.deepEqual(users.map((f) => relative(SRC, f)), ["components/app-chrome/scope-topbar.tsx"]);
});

test("the approved emblem is a versioned asset only: not referenced by the adopted shell or any route", () => {
  assert.deepEqual(src.filter((f) => readFileSync(f, "utf8").includes("scope-emblem-s-eagle")).map((f) => relative(SRC, f)), []);
});

test("circuit art stays centrally owned by scope-chrome.css with a solid fallback and no pointer capture", () => {
  const css = readFileSync(join(SRC, "components/app-chrome/scope-chrome.css"), "utf8");
  assert.ok(/background-color:\s*#000/.test(css), "solid black fallback");
  assert.ok(/pointer-events:\s*none/.test(css));
  const owners = src.filter((f) => /rc-circuit\.svg/.test(readFileSync(f, "utf8"))).map((f) => relative(SRC, f));
  assert.deepEqual(owners, ["components/app-chrome/scope-chrome.css"]);
});

test("regression: a route-local branding or background asset would be caught", () => {
  const routes = src.filter((f) => /app[\\/]observability[\\/]/.test(f));
  assert.ok(routes.length > 0);
  for (const f of routes) assert.ok(!/\/brand\/|design-references/.test(readFileSync(f, "utf8")), `${relative(SRC, f)} must not own branding assets`);
});
