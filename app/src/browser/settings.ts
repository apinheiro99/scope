import { homedir } from "node:os";
import path from "node:path";

const DEFAULT_BROWSER_PORT = 4312;
const browserPort = (env: NodeJS.ProcessEnv) => Number(env.SCOPE_BROWSER_PORT || DEFAULT_BROWSER_PORT);

/** Where SCOPE's own servers reach the browser process. */
export const browserServiceUrl = (env: NodeJS.ProcessEnv = process.env) => `http://127.0.0.1:${browserPort(env)}`;

export interface BrowserSettings {
  port: number;
  /** The sign-ins of the owner: never in the image, the repository or a backup. */
  profileDir: string;
  /** Only for tests and machines without a display; the panel browser is headed. */
  headless: boolean;
}

const APP_ROOT = path.resolve(import.meta.dirname, "../..");

const isInside = (dir: string, parent: string) => !path.relative(parent, dir).startsWith("..");

export function browserSettings(env: NodeJS.ProcessEnv = process.env): BrowserSettings {
  const profileDir = path.resolve(env.SCOPE_BROWSER_PROFILE_DIR || path.join(homedir(), ".local/share/scope/browser-profile"));
  for (const parent of [APP_ROOT, env.SCOPE_PRIVATE_DIR]) {
    if (parent && isInside(profileDir, path.resolve(parent))) throw new Error(`the browser profile must be outside ${parent} (SCOPE_BROWSER_PROFILE_DIR)`);
  }
  return { port: browserPort(env), profileDir, headless: env.SCOPE_BROWSER_HEADLESS === "1" };
}
