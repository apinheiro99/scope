// tests/browser-stage-presence.test.ts — Taiga SCOPE Story #449 / Task #463, ADR-0060. A missing browser or library set is an
// explicit `unavailable` stage with a reason. Pure: fake dependencies, no browser launched, no network.
import { pass, fail } from './helpers.mjs';
import { browserStageLaunchEnv, checkBrowserStage, type BrowserStage, type PresenceDeps } from '../src/browser-stage-presence.ts';
import { parseRejectedPackages, parseRequiredPackages, parseSimulatedInstalls, patchMiniBrowserWrapper, sysrootGioModulesDir, sysrootLibDir, sysrootMarkerFile, webkitSysrootDir } from '../src/webkit-userspace.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const SYS = '/home/u/.cache/scope-webkit-sysroot';
const WRAPPER = '#!/bin/sh\nMYDIR="$(dirname $(readlink -f $0))"\nexport LD_LIBRARY_PATH="${MYDIR}/lib:${MYDIR}/sys/lib"\nexec "${MYDIR}/bin/MiniBrowser" "$@"\n';

const deps = (files: Record<string, string>, exe: Record<BrowserStage, string | null>): PresenceDeps => ({
  executablePath: async (stage) => exe[stage],
  exists: (p) => p in files,
  readText: (p) => files[p] ?? null,
  sysroot: () => SYS,
});
const FF = '/pw/firefox-1/firefox/firefox';
const WK = '/pw/webkit-1/pw_run.sh';
const GTK_WRAPPER_PATH = '/pw/webkit-1/minibrowser-gtk/MiniBrowser';
const WPE_WRAPPER_PATH = '/pw/webkit-1/minibrowser-wpe/MiniBrowser';
const patched = patchMiniBrowserWrapper(WRAPPER, sysrootLibDir(SYS))!;

try {
  console.log('\nPresence check');
  let p = await checkBrowserStage('firefox', deps({}, { firefox: null, webkit: null }));
  check(!p.available && p.reason === 'playwright_not_installed', 'Playwright itself missing => unavailable with a reason', p);
  p = await checkBrowserStage('firefox', deps({}, { firefox: FF, webkit: WK }));
  check(!p.available && p.reason === 'firefox_browser_not_installed', 'Firefox bundle missing => unavailable with a reason', p);
  p = await checkBrowserStage('firefox', deps({ [FF]: '' }, { firefox: FF, webkit: WK }));
  check(p.available && p.reason === null, 'Firefox present => available', p);
  p = await checkBrowserStage('webkit', deps({ [WK]: '' }, { firefox: FF, webkit: WK }));
  check(!p.available && p.reason === 'webkit_libraries_not_provisioned', 'WebKit without its sysroot => unavailable with a reason', p);
  p = await checkBrowserStage('webkit', deps({ [WK]: '', [sysrootMarkerFile(SYS)]: 'x', [GTK_WRAPPER_PATH]: patched, [WPE_WRAPPER_PATH]: WRAPPER }, { firefox: FF, webkit: WK }));
  check(!p.available && p.reason === 'webkit_wrapper_not_patched', 'headless WebKit is unavailable when only the GTK wrapper is patched but the WPE wrapper actually used by --headless is not', p);
  p = await checkBrowserStage('webkit', deps({ [WK]: '', [sysrootMarkerFile(SYS)]: 'x', [GTK_WRAPPER_PATH]: WRAPPER, [WPE_WRAPPER_PATH]: patched }, { firefox: FF, webkit: WK }));
  check(p.available, 'WebKit with sysroot and the headless WPE wrapper patched => available', p);

  console.log('\nLaunch environment');
  const env = browserStageLaunchEnv('webkit', { sysroot: () => SYS });
  check(env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS === '1' && env.GIO_EXTRA_MODULES === sysrootGioModulesDir(SYS), 'WebKit launch env skips host validation and finds the TLS modules', env);
  check(Object.keys(browserStageLaunchEnv('firefox', { sysroot: () => SYS })).length === 0, 'Firefox needs no extra environment');
  check(webkitSysrootDir({ SCOPE_WEBKIT_SYSROOT: '/x/y' }, '/home/u') === '/x/y' && webkitSysrootDir({}, '/home/u') === '/home/u/.cache/scope-webkit-sysroot', 'sysroot location: environment override, else the user cache');

  console.log('\nProvisioning helpers');
  check(patched.includes(`:${sysrootLibDir(SYS)}"`) && patchMiniBrowserWrapper(patched, sysrootLibDir(SYS)) === patched, 'wrapper patch adds the library directory and is idempotent');
  check(patchMiniBrowserWrapper('#!/bin/sh\nexec x\n', '/d') === null, 'an unknown wrapper layout is never rewritten blindly');
  check(JSON.stringify(parseRequiredPackages('set -eu\nREQUIREDPACKAGES="libfoo:amd64 libbar  libfoo:amd64 glib-networking"\n')) === JSON.stringify(['libfoo:amd64', 'libbar', 'glib-networking']), 'package list is read from install-dependencies.sh, deduplicated');
  check(JSON.stringify(parseSimulatedInstalls('Inst libgtk-4-1 (4.18 Debian:13/stable [amd64])\nInst libc6 [2.40-1] (2.41-1 Debian:13 [amd64])\nConf libgtk-4-1 (4.18)\n')) === JSON.stringify(['libgtk-4-1']), 'simulated install keeps new packages, not upgrades');
  check(JSON.stringify(parseRejectedPackages('E: Unable to locate package libx:amd64\nE: Package liby has no installation candidate\n')) === JSON.stringify(['libx:amd64', 'liby']), 'packages apt rejects are identified for a retry');
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
