// What is this project's own: which tests exist and how one of them runs. The algorithm is test-split.mjs.
import { globSync } from "node:fs";
import process from "node:process";

const files = (...patterns) => () => patterns.flatMap((p) => globSync(p, { cwd: "app" })).map((f) => f.replaceAll("\\", "/")).sort();
// Same directories that tests/support/canonical-layout.ts keeps out of the core suite.
const OWN_JOB = /^tests\/(web|browser|visual|prerequisites|standalone|fixtures|support)\//;

const npm = "(cd app && bash scripts/ci/npm-ci-retry.sh . ../.npm)";
const npmWeb = "(cd app && bash scripts/ci/npm-ci-retry.sh web ../../.npm)";
const waitDb = `(cd app && node -e 'const {Client}=require("pg"); let n=0; const go=async()=>{for(;;){try{const c=new Client({connectionString:process.env.SCOPE_TEST_DATABASE_URL});await c.connect();await c.end();break}catch(e){if(++n>=60)throw e;await new Promise(r=>setTimeout(r,1000));}}};go()')`;
const pgClient = [
  "apt-get update && apt-get install -y --no-install-recommends ca-certificates curl",
  "install -d -m 0755 /etc/apt/keyrings && curl -fsSL --retry 5 --retry-all-errors --connect-timeout 30 https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /etc/apt/keyrings/postgresql.asc",
  'echo "deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list',
  "apt-get update && apt-get install -y --no-install-recommends postgresql-client-19",
];
const browserTools = "apt-get update && apt-get install -y --no-install-recommends poppler-utils fonts-noto-cjk";
// The panel browser is Google Chrome, which the Playwright image does not carry.
const chrome = "(cd app && npx playwright install chrome)";
// One value for both sides: the service and the connection string must agree.
const dbPassword = "not-a-scope_ci_password";
const database = {
  services: [{ name: "pgvector/pgvector:0.8.7-pg19", alias: "postgres" }],
  variables: {
    POSTGRES_DB: "scope_ci",
    POSTGRES_USER: "scope",
    POSTGRES_PASSWORD: dbPassword,
    SCOPE_TEST_DATABASE_URL: `postgresql://scope:${dbPassword}@postgres:5432/scope_ci`,
  },
};
const node = (file, ...env) => ({ cmd: "env", args: [...env, process.execPath, "--import", "tsx", "--test", file], cwd: "app" });

export default {
  default: {
    tags: ["scope"],
    image: "node:24-bookworm",
    cache: { key: { files: ["app/package-lock.json", "app/web/package-lock.json"] }, paths: [".npm/"] },
    before_script: [],
  },
  groups: {
    core: {
      list: () => files("tests/**/*.test.ts", "tests/**/*.test.mjs")().filter((f) => !OWN_JOB.test(f)),
      command: (file) => ({ cmd: process.execPath, args: ["tests/run-suites.ts", "--only", file.slice("tests/".length)], cwd: "app" }),
      concurrency: 1,
      setup: [...pgClient, npm, waitDb],
      job: { ...database, timeout: "1h" },
    },
    web: {
      list: files("tests/web/**/*.test.ts"),
      command: (file) => node(file, "TSX_TSCONFIG_PATH=web/tsconfig.json"),
      concurrency: 1,
      setup: [npm, npmWeb, waitDb],
      job: { ...database, timeout: "1h" },
    },
    browser: {
      list: files("tests/browser/*.test.ts", "tests/browser/*.test.mjs", "tests/prerequisites/validation.test.ts"),
      command: (file) => (file.startsWith("tests/prerequisites/")
        ? { cmd: process.execPath, args: ["tests/support/run-isolated-suite.mjs", file], cwd: "app" }
        : { cmd: process.execPath, args: ["--test", file], cwd: "app" }),
      concurrency: 1,
      setup: [browserTools, npm, chrome],
      job: { image: "mcr.microsoft.com/playwright:v1.62.1-noble", timeout: "1h" },
    },
    visual: {
      list: () => ["visual"],
      command: () => ({ cmd: "npm", args: ["run", "test:visual"], cwd: "app" }),
      setup: [browserTools, npm, npmWeb, waitDb],
      artifacts: ["app/test-results/"],
      job: { ...database, image: "mcr.microsoft.com/playwright:v1.62.1-noble", timeout: "1h" },
    },
    // Browser journeys over the built panel, the real API and a throwaway schema (app/tests/support/web-stack.ts).
    e2e: {
      list: () => ["e2e"],
      command: () => ({ cmd: "npm", args: ["run", "test:e2e"], cwd: "app" }),
      setup: [browserTools, npm, npmWeb, chrome, waitDb],
      artifacts: ["app/test-results/"],
      job: { ...database, image: "mcr.microsoft.com/playwright:v1.62.1-noble", timeout: "1h" },
    },
  },
};
