// Child process used by tests/intake-queue-store.test.ts to prove claim behavior
// across real processes. Usage: node intake-queue-worker.ts <db> <owner> <drain|crash>
//  - drain: claims in batches and completes every item until none is left; prints the claimed ids as JSON.
//  - crash: claims one item and dies without completing it (a worker crash); prints the id.
import { DbDriver } from "../../src/db/driver.ts";
import { claimIntakeItems, completeIntakeItem } from "../../src/intake-queue-store.ts";

const [dbPath, owner, mode] = process.argv.slice(2);
const db = new DbDriver(dbPath);

if (mode === "crash") {
  const [item] = await claimIntakeItems(db, { owner, limit: 1, leaseMs: 1000 });
  console.log(JSON.stringify([item?.intakeId ?? null]));
  process.exit(0);
}

const ids: number[] = [];
for (;;) {
  const batch = await claimIntakeItems(db, { owner, limit: 5, leaseMs: 60_000 });
  if (batch.length === 0) break;
  for (const item of batch) {
    ids.push(item.intakeId);
    await completeIntakeItem(db, item.intakeId, owner, { status: "success", extractionStatus: "ok" });
  }
}
await db.close();
console.log(JSON.stringify(ids));
