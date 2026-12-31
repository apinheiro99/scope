import type { DbDriver } from './db/driver.ts';
import { getActiveRecipe } from './provider-recipe-store.ts';

export interface RuntimeStrategyExport {
  schema: 'scope.runtime-strategy-export.v1';
  provider: string;
  runtimeRecipeVersion: number;
  recipeSchemaVersion: number;
  spec: unknown;
}

/** Read-only bridge from runtime-learned operational truth to a reviewable, versionable artifact. */
export async function exportRuntimeStrategy(db: DbDriver, provider: string): Promise<RuntimeStrategyExport> {
  const lane = provider.trim();
  if (!lane) throw new Error('provider is required');
  const recipe = await getActiveRecipe(db, lane, '');
  if (!recipe) throw new Error(`no active lane strategy for ${lane}`);
  return {
    schema: 'scope.runtime-strategy-export.v1',
    provider: lane,
    runtimeRecipeVersion: recipe.version,
    recipeSchemaVersion: recipe.schemaVersion,
    spec: recipe.spec,
  };
}

export function serializeRuntimeStrategyExport(value: RuntimeStrategyExport): string {
  return JSON.stringify(value, null, 2) + '\n';
}
