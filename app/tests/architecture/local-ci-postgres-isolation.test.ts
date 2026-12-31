import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_ROOT } from "../support/canonical-layout.ts";

const script = readFileSync(join(APP_ROOT, "scripts/ci/local-validate-background.sh"), "utf8");
const dumpWrapper = readFileSync(join(APP_ROOT, "scripts/postgres/pg_dump-container.sh"), "utf8");
const restoreWrapper = readFileSync(join(APP_ROOT, "scripts/postgres/pg_restore-container.sh"), "utf8");

test("local full validation owns a disposable PostgreSQL server", () => {
  assert.match(script, /docker_bin=.*SCOPE_DOCKER_BIN/);
  assert.match(script, /scope-ci-postgres-/);
  assert.doesNotMatch(script, /docker_bin\" run -d --rm/, "crashed test Postgres must remain inspectable until trap capture");
  assert.match(script, /POSTGRES_DB=scope_test/);
  assert.match(script, /POSTGRES_HOST_AUTH_METHOD=trust/);
  assert.match(script, /pg_isready -U scope_test -d scope_test/);
  assert.match(script, /cat \/proc\/1\/comm/);
  assert.match(script, /pg_pid1.*postgres/);
  assert.match(script, /export SCOPE_TEST_DATABASE_URL="postgresql:\/\/scope_test@127\.0\.0\.1:/);
  assert.match(script, /export SCOPE_POSTGRES_CONTAINER="\$test_pg_container"/);
  assert.match(script, /export SCOPE_POSTGRES_HOST_PORT="\$test_pg_port"/);
  assert.match(script, /export SCOPE_POSTGRES_CONTAINER_PORT=5432/);
  assert.match(script, /trap cleanup_test_postgres EXIT INT TERM/);
});

test("container pg_dump/pg_restore rewrite only the explicitly declared host-port pair", () => {
  for (const wrapper of [dumpWrapper, restoreWrapper]) {
    assert.match(wrapper, /SCOPE_POSTGRES_HOST_PORT/);
    assert.match(wrapper, /SCOPE_POSTGRES_CONTAINER_PORT/);
    assert.match(wrapper, /127\.0\.0\.1:/);
  }
});

test("local full validation never reuses the operational PostgreSQL target", () => {
  assert.match(script, /unset SCOPE_DATABASE_URL/);
  assert.doesNotMatch(script, /SCOPE_TEST_DATABASE_URL=.*SCOPE_DATABASE_URL/);
  assert.doesNotMatch(script, /\/scope_test.*SCOPE_DATABASE_URL/);
});
