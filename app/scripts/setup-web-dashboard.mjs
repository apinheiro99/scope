#!/usr/bin/env node
/**
 * Builds and installs/repairs the SCOPE web dashboard as a production Next.js
 * systemd --user service. Development remains `npm run dev`; the supervised
 * long-lived service always runs an immutable `next build` result via `next start`.
 *
 * Idempotent: safe to re-run after every clone/setup or environment rebuild.
 *
 * Usage: node scripts/setup-web-dashboard.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const WEB_ROOT = path.join(APP_ROOT, "web");
const HOME = os.homedir();
const UNIT_DIR = path.join(HOME, ".config", "systemd", "user");
const UNIT_PATH = path.join(UNIT_DIR, "scope-web.service");

function resolveNpmBin() {
  // npm ships next to the running node interpreter (nvm/local install) —
  // resolve it relative to process.execPath rather than hardcoding a path.
  return path.join(path.dirname(process.execPath), "npm");
}

function unitContents() {
  const nodeDir = path.dirname(process.execPath);
  const npmBin = resolveNpmBin();
  return `[Unit]
Description=SCOPE Web Dashboard (Next.js production server)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${WEB_ROOT}
Environment=PATH=${nodeDir}:/usr/local/bin:/usr/bin:/bin
ExecStart=${process.execPath} --require ${APP_ROOT}/node_modules/tsx/dist/preflight.cjs --import file://${APP_ROOT}/node_modules/tsx/dist/loader.mjs ${APP_ROOT}/src/log-capture.ts web scope-web -- ${npmBin} run start
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function run(cmd, args) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const uid = os.userInfo().uid;
  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    DBUS_SESSION_BUS_ADDRESS:
      process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${uid}/bus`,
  };
  execFileSync(cmd, args, { stdio: "inherit", env });
}

function main() {
  mkdirSync(UNIT_DIR, { recursive: true });
  const next = unitContents();
  const prev = existsSync(UNIT_PATH) ? readFileSync(UNIT_PATH, "utf8") : null;
  if (prev !== next) {
    writeFileSync(UNIT_PATH, next);
    console.log(`Wrote ${UNIT_PATH}`);
  } else {
    console.log(`${UNIT_PATH} already up to date`);
  }

  const user = os.userInfo().username;
  try {
    run("loginctl", ["enable-linger", user]);
  } catch (err) {
    console.warn(`WARN: loginctl enable-linger failed (${err.message}); the dashboard will not survive full host reboot without it.`);
  }

  // Build first, then restart onto exactly that artifact. Stop any dev/old production process so it cannot hold `.next`.
  try { run("systemctl", ["--user", "stop", "scope-web.service"]); } catch { /* first install */ }
  run(resolveNpmBin(), ["--prefix", WEB_ROOT, "run", "build"]);
  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", "scope-web.service"]);
  run("systemctl", ["--user", "restart", "scope-web.service"]);
  run("systemctl", ["--user", "status", "scope-web.service", "--no-pager"]);

  console.log(
    "\nDone. The web dashboard is now a supervised systemd --user unit " +
      "(Restart=always) and will survive logout/container restart via linger.",
  );
}

main();
