import { DbDriver, runtimeDatabaseTarget } from "../db/driver.ts";

export function deriveDbPath(pipelinePath: string): string {
  return runtimeDatabaseTarget(process.env.SCOPE_PIPELINE_DB?.trim() ?? pipelinePath);
}

export async function openDriver(target: string = runtimeDatabaseTarget(process.env.SCOPE_PIPELINE_DB?.trim())): Promise<DbDriver> {
  return new DbDriver(target);
}

export function pipelineDbPathFor(pipelineFile: string): string {
  return runtimeDatabaseTarget(process.env.SCOPE_PIPELINE_DB?.trim() ?? pipelineFile);
}
