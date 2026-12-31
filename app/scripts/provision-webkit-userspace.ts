#!/usr/bin/env node
// scripts/provision-webkit-userspace.ts — Playwright WebKit on a host without root. Taiga SCOPE Story #449 / Task #463, ADR-0060.
//
//   node scripts/provision-webkit-userspace.ts            install browsers, provision libraries, verify
//   node scripts/provision-webkit-userspace.ts --check    only report presence (exit 1 when a stage is unavailable)
//
// Steps: `playwright install firefox webkit` (no --with-deps), then the Debian libraries Playwright lists for WebKit are
// fetched with `apt-get download` and unpacked with `dpkg-deb -x` into the user-cache sysroot, and the MiniBrowser wrapper
// gets that directory on its LD_LIBRARY_PATH. Never root, never sudo. Best effort and idempotent: a failure leaves the
// stage `unavailable` (the ladder skips it); it never breaks `npm run setup`.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from "node:fs";
import path from "node:path";
import { checkBrowserStage, browserStageLaunchEnv } from "../src/browser-stage-presence.ts";
import { parseRejectedPackages, parseRequiredPackages, parseSimulatedInstalls, patchMiniBrowserWrapper, sysrootLibDir, sysrootMarkerFile, webkitSysrootDir } from "../src/webkit-userspace.ts";

const APP_ROOT = path.resolve(import.meta.dirname, "..");
const log = (m: string) => console.log(`[webkit-userspace] ${m}`);

async function report(): Promise<boolean> {
  let ok = true;
  for (const stage of ["firefox", "webkit"] as const) {
    const p = await checkBrowserStage(stage);
    log(`${stage}: ${p.available ? "available" : `unavailable (${p.reason})`}`);
    ok &&= p.available;
  }
  return ok;
}

function playwrightWebkitRoot(): string | null {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0"
    ? process.env.PLAYWRIGHT_BROWSERS_PATH
    : path.join(process.env.HOME ?? "", ".cache", "ms-playwright");
  if (!existsSync(root)) return null;
  const dir = readdirSync(root).filter((d) => /^webkit-\d+$/.test(d)).sort().pop();
  return dir ? path.join(root, dir) : null;
}

// A private apt state under the sysroot: the system package lists may be older than the mirror (a 404 on download) and
// cannot be refreshed without root, but apt can keep its own lists and cache in a user-owned directory.
function aptOptions(sysroot: string): string[] {
  const state = path.join(sysroot, ".apt");
  for (const d of ["lists/partial", "cache/archives/partial"]) mkdirSync(path.join(state, d), { recursive: true });
  return [`-o`, `Dir::State::lists=${path.join(state, "lists")}`, `-o`, `Dir::Cache=${path.join(state, "cache")}`, `-o`, `Debug::NoLocking=1`];
}

function simulate(packages: string[], apt: string[]): string[] {
  let pkgs = packages;
  for (let i = 0; i < 12; i++) {
    const r = spawnSync("apt-get", [...apt, "-s", "install", "--no-install-recommends", ...pkgs], { encoding: "utf8" });
    const out = `${r.stdout}\n${r.stderr}`;
    const rejected = parseRejectedPackages(out);
    if (r.status !== 0 && rejected.length > 0) {
      pkgs = pkgs.filter((p) => !rejected.includes(p) && !rejected.includes(p.replace(/:amd64$/, "")));
      continue;
    }
    if (r.status !== 0) throw new Error(`apt-get -s install failed: ${out.split("\n").slice(-4).join(" | ")}`);
    return parseSimulatedInstalls(out);
  }
  throw new Error("apt-get -s install kept rejecting packages");
}

async function main(): Promise<void> {
  if (process.argv.includes("--check")) {
    process.exit((await report()) ? 0 : 1);
  }

  log("installing Playwright Firefox and WebKit (no system dependencies, no root)");
  execFileSync("npx", ["playwright", "install", "firefox", "webkit"], { stdio: "inherit", cwd: APP_ROOT });

  const root = playwrightWebkitRoot();
  const headlessDir = root ? path.join(root, "minibrowser-wpe") : null;
  if (!headlessDir || !existsSync(path.join(headlessDir, "install-dependencies.sh"))) throw new Error("Playwright headless WebKit/WPE directory not found after install");
  const sysroot = webkitSysrootDir();
  const libDir = sysrootLibDir(sysroot);
  const wrapperPath = path.join(headlessDir, "MiniBrowser");
  const wrapper = readFileSync(wrapperPath, "utf8");
  const alreadyPatched = wrapper.includes(libDir);

  // `headless: true` uses the WPE bundle. Provision from that bundle's dependency manifest, and re-run once when an
  // older installation only patched GTK: the WPE manifest has a few dependencies GTK does not request.
  if (!existsSync(sysrootMarkerFile(sysroot)) || !alreadyPatched) {
    const required = parseRequiredPackages(readFileSync(path.join(headlessDir, "install-dependencies.sh"), "utf8"));
    if (required.length === 0) throw new Error("could not read the headless WebKit/WPE package list from install-dependencies.sh");
    const apt = aptOptions(sysroot);
    log("refreshing the private apt package lists (no root)");
    execFileSync("apt-get", [...apt, "update"], { stdio: "inherit" });
    const wanted = simulate(required, apt);
    log(`${wanted.length} package(s) to fetch into ${sysroot}`);
    const debs = path.join(sysroot, ".debs");
    mkdirSync(debs, { recursive: true });
    for (let i = 0; i < wanted.length; i += 20) {
      execFileSync("apt-get", [...apt, "download", ...wanted.slice(i, i + 20)], { cwd: debs, stdio: "inherit" });
    }
    for (const deb of readdirSync(debs).filter((f) => f.endsWith(".deb"))) execFileSync("dpkg-deb", ["-x", path.join(debs, deb), sysroot]);
    writeFileSync(sysrootMarkerFile(sysroot), `${new Date().toISOString()}\n${wanted.join("\n")}\n`);
  } else {
    log(`headless WebKit/WPE sysroot already provisioned at ${sysroot}`);
  }

  const patched = patchMiniBrowserWrapper(wrapper, libDir);
  if (patched === null) throw new Error("headless WPE MiniBrowser wrapper has no LD_LIBRARY_PATH line; layout changed, not patching blindly");
  if (patched !== wrapper) {
    if (!existsSync(`${wrapperPath}.orig`)) copyFileSync(wrapperPath, `${wrapperPath}.orig`);
    writeFileSync(wrapperPath, patched);
    log("headless WPE MiniBrowser wrapper patched");
  }

  Object.assign(process.env, browserStageLaunchEnv("webkit"));
  const ok = await report();
  for (const engine of ["firefox", "webkit"] as const) {
    const pw = await import("playwright");
    try {
      const b = await pw[engine].launch({ headless: true, timeout: 40_000 });
      log(`${engine} launches headless: version ${b.version()}`);
      await b.close();
    } catch (e) {
      log(`${engine} did not launch: ${String((e as Error).message).split("\n")[0]}`);
    }
  }
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.warn(`[webkit-userspace] did not complete (${(e as Error).message}); the stage stays unavailable, nothing else is affected.`);
  process.exit(1);
});
