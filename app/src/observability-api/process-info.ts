// process-info.ts — what the API process knows about itself (uptime, version). Shared by /health, /meta and the Observability screen snapshot.
import { readFileSync } from "node:fs";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");
const START_TIME = Date.now();

export function version(): string {
  try {
    return readFileSync(path.join(APP_ROOT, "VERSION"), "utf8").split("#")[0].trim();
  } catch {
    return "unknown";
  }
}

export const uptimeSeconds = (): number => Math.floor((Date.now() - START_TIME) / 1000);
