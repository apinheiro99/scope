import fs from "node:fs";
import { ExplorerView } from "@/components/explore/explorer-view";
import { seedExploreFilters } from "@/lib/core/portals";
import { scopeRoot } from "@/lib/scope";
import { loadApplications } from "@/lib/application-source";
import { readActiveResumeRoles } from "@/lib/resumes-source";
import { DEFAULT_FILTERS } from "@/lib/explore";

// Read live data at request time so a bare checkout (or `next build` with no
// SCOPE_APP_ROOT) never fails — discovery seeds are best-effort.
export const dynamic = "force-dynamic";

export default async function ExplorePage() {
  let seed: { filters: typeof DEFAULT_FILTERS; seededFrom: string[] } = { filters: DEFAULT_FILTERS, seededFrom: [] };
  try {
    seed = seedExploreFilters();
  } catch {
    /* bare checkout → defaults */
  }
  const roles = await readActiveResumeRoles();
  if (roles.length) {
    seed = { filters: { ...seed.filters, positive: roles }, seededFrom: ["active resume", ...seed.seededFrom.filter((source) => source === "portals.yml")] };
  }
  let rootExists = false;
  try {
    rootExists = fs.existsSync(scopeRoot());
  } catch {
    /* ignore */
  }
  return (
    <ExplorerView seed={seed} appsSnapshot={await loadApplications()} rootExists={rootExists} />
  );
}
