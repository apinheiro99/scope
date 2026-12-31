import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ROOT_SCRIPTS, rootScript } from "../../../web/src/lib/scope";

test("every core script the web runs exists in the checkout", () => {
  process.env.SCOPE_APP_ROOT = path.resolve(import.meta.dirname, "../../..");
  for (const name of Object.keys(ROOT_SCRIPTS) as (keyof typeof ROOT_SCRIPTS)[]) {
    assert.ok(fs.existsSync(rootScript(name)), name);
  }
});
