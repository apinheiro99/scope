// The panel names the release it runs and nothing else: no web build number, maturity channel or report
// button, on staging or production (owner, 2026-12-27). Staging has no release tag yet, so it shows none.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GET } from "../../web/src/app/api/version/route";

const src = fileURLToPath(new URL("../../web/src/", import.meta.url));
const read = (file: string) => readFileSync(src + file, "utf8");

test("the version endpoint answers only the release of the deploy", async () => {
  process.env.SCOPE_VERSION = "v2026.12.000141";
  assert.deepEqual(await GET().json(), { release: "v2026.12.000141" });
  delete process.env.SCOPE_VERSION;
  assert.deepEqual(await GET().json(), { release: "" });
});

test("the sidebar shows no placeholder when there is no release", () => {
  assert.doesNotMatch(read("components/app-chrome/release-version.tsx"), /"dev"|alpha/i);
});

test("the panel has no alpha badge and no report button", () => {
  assert.equal(existsSync(src + "components/beta"), false);
  const shown = globSync("**/*.tsx", { cwd: src }).filter((file) => /BetaBanner|Report a bug|web-alpha/.test(read(file)));
  assert.deepEqual(shown, []);
});
