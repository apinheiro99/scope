import path from "node:path";
import { scopeRoot } from "@/lib/scope";

export function webStateDir(): string {
  return path.join(process.env.SCOPE_PRIVATE_DIR || scopeRoot(), "data", "web");
}

export function webTempDir(): string {
  return path.join(scopeRoot(), "tmp", "web");
}
