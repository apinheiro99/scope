// scripts/sweep-retrieval-policies.ts — operator tool: applies the configured expired/mismatch policies to records already settled
// (`--dry-run` only reports). Taiga SCOPE Task #837: this used to be `node src/retrieval-retry-run.ts --sweep-policies`; that module is now an
// execution primitive of the onboarding pool with no command-line entry, so the one-shot sweep lives here.
import { sweepOnce } from "../src/retrieval-retry-run.ts";
import { runtimeDatabaseTarget } from "../src/db/driver.ts";

const result = await sweepOnce(runtimeDatabaseTarget(), { dryRun: process.argv.includes("--dry-run") });
console.log(JSON.stringify(result));
