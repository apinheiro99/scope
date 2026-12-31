// src/browser-stage-presence.ts — is a browser stage of the retrieval ladder usable on this host? Taiga SCOPE Story #449 /
// Task #463, ADR-0060. A missing browser or library set is an explicit `unavailable` stage with a reason, never a crash.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { sysrootLibDir, sysrootMarkerFile, webkitLaunchEnv, webkitSysrootDir } from "./webkit-userspace.ts";

export type BrowserStage = "firefox" | "webkit";

export interface StagePresence {
  stage: BrowserStage;
  available: boolean;
  /** Why the stage is not usable; null when it is. */
  reason: string | null;
}

export interface PresenceDeps {
  /** Playwright's executable path for the engine, or null when Playwright itself cannot be loaded. */
  executablePath(stage: BrowserStage): Promise<string | null>;
  exists(p: string): boolean;
  readText(p: string): string | null;
  sysroot(): string;
}

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

export const realPresenceDeps: PresenceDeps = {
  async executablePath(stage) {
    try {
      const pw = await import("playwright");
      return pw[stage].executablePath();
    } catch {
      return null;
    }
  },
  exists: existsSync,
  readText,
  sysroot: () => webkitSysrootDir(),
};

/** Checks one browser stage without launching it. */
export async function checkBrowserStage(stage: BrowserStage, deps: PresenceDeps = realPresenceDeps): Promise<StagePresence> {
  const unavailable = (reason: string): StagePresence => ({ stage, available: false, reason });
  const exe = await deps.executablePath(stage);
  if (!exe) return unavailable("playwright_not_installed");
  if (!deps.exists(exe)) return unavailable(`${stage}_browser_not_installed`);
  if (stage === "firefox") return { stage, available: true, reason: null };

  // WebKit also needs its host libraries: either provisioned into the sysroot, or already present on the host.
  const sysroot = deps.sysroot();
  if (!deps.exists(sysrootMarkerFile(sysroot))) return unavailable("webkit_libraries_not_provisioned");
  // Playwright's Linux `headless: true` path selects minibrowser-wpe in pw_run.sh; validate the wrapper production actually launches.
  const wrapper = deps.readText(path.join(path.dirname(exe), "minibrowser-wpe", "MiniBrowser"));
  if (wrapper === null || !wrapper.includes(sysrootLibDir(sysroot))) return unavailable("webkit_wrapper_not_patched");
  return { stage, available: true, reason: null };
}

/** Environment a launch of this stage needs (empty for Firefox). */
export function browserStageLaunchEnv(stage: BrowserStage, deps: Pick<PresenceDeps, "sysroot"> = realPresenceDeps): Record<string, string> {
  return stage === "webkit" ? webkitLaunchEnv(deps.sysroot()) : {};
}
