import fs from "node:fs";
import path from "node:path";
import { scopeRoot } from "@/lib/scope";

/** The person's copy (private folder) wins over the checkout's. */
export function readProjectFile(relative: string): string | null {
  for (const base of [process.env.SCOPE_PRIVATE_DIR, scopeRoot()]) {
    if (!base) continue;
    const file = path.join(base, relative);
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  }
  return null;
}
