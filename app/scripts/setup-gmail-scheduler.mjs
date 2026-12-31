#!/usr/bin/env node
/**
 * Installs/repairs the persistent Gmail Intake scheduler as a systemd --user
 * service, so it auto-starts, is supervised (Restart=always), and survives
 * container/host restarts without root — via `loginctl enable-linger`.
 *
 * Idempotent: safe to re-run after every clone/setup or environment rebuild.
 * No .sh file, no executable bit required (systemd invokes node directly).
 *
 * Usage: node scripts/setup-gmail-scheduler.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const HOME = os.homedir();
const UNIT_DIR = path.join(HOME, ".config", "systemd", "user");
const UNIT_PATH = path.join(UNIT_DIR, "scope-gmail-intake.service");

function resolveNodeBin() {
  // Prefer the interpreter currently running this script — matches whatever
  // Node/nvm version is actually active in this environment.
  return process.execPath;
}

function unitContents() {
  const nodeBin = resolveNodeBin();
  const preflight = path.join(APP_ROOT, "node_modules", "tsx", "dist", "preflight.cjs");
  const loader = path.join(APP_ROOT, "node_modules", "tsx", "dist", "loader.mjs");
  return `[Unit]
Description=SCOPE Gmail Intake Scheduler
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_ROOT}
Environment=NODE_ENV=production
ExecStart=${nodeBin} --require ${preflight} --import file://${loader} src/log-capture.ts gmail-intake-scheduler scope-gmail-intake.service -- ${nodeBin} --require ${preflight} --import file://${loader} src/gmail-intake-scheduler.ts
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
    console.warn(`WARN: loginctl enable-linger failed (${err.message}); the scheduler will not survive full host reboot without it.`);
  }

  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", "--now", "scope-gmail-intake.service"]);
  run("systemctl", ["--user", "status", "scope-gmail-intake.service", "--no-pager"]);

  console.log(
    "\nDone. The scheduler is now a supervised systemd --user unit " +
      "(Restart=always) and will survive logout/container restart via linger.",
  );
}

main();
