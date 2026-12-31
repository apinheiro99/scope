// src/webkit-userspace.ts — what Playwright WebKit needs on a host without root. Taiga SCOPE Story #449 / Task #463, ADR-0060.
//
// Playwright's WebKit build links against GTK 4, GStreamer and ~40 other Debian libraries. On a host where they are not
// installed and `apt-get install` is not available, the same libraries are fetched with `apt-get download`, unpacked with
// `dpkg-deb -x` into a sysroot under the user cache, and the browser wrapper is told where to find them. Pure helpers only:
// the provisioning script and the presence check share them; nothing here touches the network or spawns a process.
import os from "node:os";
import path from "node:path";

/** The one place the sysroot location is read: an environment override, else the user cache. */
export function webkitSysrootDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.SCOPE_WEBKIT_SYSROOT?.trim() || path.join(home, ".cache", "scope-webkit-sysroot");
}

/** Where the extracted libraries land (Debian multiarch, usr-merged). */
export const sysrootLibDir = (sysroot: string): string => path.join(sysroot, "usr", "lib", "x86_64-linux-gnu");
export const sysrootGioModulesDir = (sysroot: string): string => path.join(sysrootLibDir(sysroot), "gio", "modules");
/** Written after a successful provisioning; the presence check reads it. */
export const sysrootMarkerFile = (sysroot: string): string => path.join(sysroot, ".scope-provisioned");

/** Environment a WebKit launch needs: skip the host-library validation (the wrapper supplies them) and find TLS modules. */
export function webkitLaunchEnv(sysroot: string): Record<string, string> {
  return { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "1", GIO_EXTRA_MODULES: sysrootGioModulesDir(sysroot) };
}

/** Package names from the `REQUIREDPACKAGES="..."` assignment of Playwright's `install-dependencies.sh`. */
export function parseRequiredPackages(installScript: string): string[] {
  const m = installScript.match(/REQUIREDPACKAGES="([^"]*)"/);
  if (!m) return [];
  return [...new Set(m[1].split(/\s+/).filter(Boolean))];
}

/** Packages `apt-get -s install` would newly install (an upgrade of an installed package is not wanted: `Inst name [old] (new)`). */
export function parseSimulatedInstalls(aptOutput: string): string[] {
  const names: string[] = [];
  for (const line of aptOutput.split("\n")) {
    const m = line.match(/^Inst (\S+) \(/);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Package names apt refuses (`Unable to locate package X`, `Package X has no installation candidate`), to drop and retry. */
export function parseRejectedPackages(aptOutput: string): string[] {
  const out = new Set<string>();
  for (const m of aptOutput.matchAll(/Unable to locate package (\S+)/g)) out.add(m[1]);
  for (const m of aptOutput.matchAll(/Package (\S+) has no installation candidate/g)) out.add(m[1]);
  return [...out];
}

const LD_LINE = /^export LD_LIBRARY_PATH="([^"\n]*)"$/m;

/**
 * Extends the `LD_LIBRARY_PATH` of Playwright's MiniBrowser wrapper with the sysroot library directory. Idempotent:
 * returns the text unchanged when the directory is already present, and null when the wrapper has no such line
 * (an unknown wrapper layout is never rewritten blindly).
 */
export function patchMiniBrowserWrapper(wrapper: string, libDir: string): string | null {
  const m = wrapper.match(LD_LINE);
  if (!m) return null;
  if (m[1].split(":").includes(libDir)) return wrapper;
  return wrapper.replace(LD_LINE, `export LD_LIBRARY_PATH="${m[1]}:${libDir}"`);
}
