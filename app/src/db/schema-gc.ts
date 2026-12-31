// Canonical maintenance owner for orphan PostgreSQL test schemas (STD-0004 / STD-0006).
import type { DbDriver } from "./driver.ts";

export interface TestSchemaGcReport {
  candidates: string[];
  crossDependenciesToPublic: number;
  deleted: string[];
  dryRun: boolean;
}

export async function inspectTestSchemas(db: DbDriver): Promise<{ schemas: string[]; crossDependenciesToPublic: number }> {
  const schemas = (await db.query<{ schema_name: string }>(
    "SELECT schema_name FROM information_schema.schemata WHERE schema_name ~ '^scope_test_[a-f0-9]{20}$' ORDER BY schema_name",
  )).map((r) => r.schema_name);
  const [deps] = await db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n
       FROM pg_depend d
       JOIN pg_class c ON c.oid = d.objid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class r ON r.oid = d.refobjid
       JOIN pg_namespace rn ON rn.oid = r.relnamespace
      WHERE n.nspname ~ '^scope_test_[a-f0-9]{20}$'
        AND rn.nspname = 'public'`,
  );
  return { schemas, crossDependenciesToPublic: deps?.n ?? 0 };
}

export async function gcTestSchemas(db: DbDriver, opts: { apply?: boolean } = {}): Promise<TestSchemaGcReport> {
  const inspected = await inspectTestSchemas(db);
  const report: TestSchemaGcReport = {
    candidates: inspected.schemas,
    crossDependenciesToPublic: inspected.crossDependenciesToPublic,
    deleted: [],
    dryRun: opts.apply !== true,
  };
  if (!opts.apply) return report;
  if (inspected.crossDependenciesToPublic !== 0) {
    throw new Error(`refusing test-schema GC: ${inspected.crossDependenciesToPublic} dependency/dependencies point at public`);
  }
  for (const schema of inspected.schemas) {
    if (!/^scope_test_[a-f0-9]{20}$/.test(schema)) {
      throw new Error(`refusing unexpected test schema name: ${schema}`);
    }
    await db.exec(`DROP SCHEMA "${schema}" CASCADE`);
    report.deleted.push(schema);
  }
  return report;
}
