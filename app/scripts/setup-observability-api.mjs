#!/usr/bin/env node
/**
 * Installs/repairs the Observability API as a systemd --user service —
 * mirrors scripts/setup-scan-scheduler.mjs exactly (same unit shape, same
 * linger/daemon-reload/enable sequence).
 *
 * Idempotent: safe to re-run after every clone/setup or environment rebuild.
 *
 * Usage: node scripts/setup-observability-api.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const HOME = os.homedir();
const UNIT_DIR = path.join(HOME, ".config", "systemd", "user");
const UNIT_PATH = path.join(UNIT_DIR, "scope-observability-api.service");

function resolveNodeBin() {
  return process.execPath;
}

function unitContents() {
  const nodeBin = resolveNodeBin();
  const preflight = path.join(APP_ROOT, "node_modules", "tsx", "dist", "preflight.cjs");
  const loader = path.join(APP_ROOT, "node_modules", "tsx", "dist", "loader.mjs");
  return `[Unit]
Description=SCOPE Observability API (Fastify)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_ROOT}
Environment=NODE_ENV=production
ExecStart=${nodeBin} --require ${preflight} --import file://${loader} src/log-capture.ts observability-api scope-observability-api -- ${nodeBin} --require ${preflight} --import file://${loader} src/observability-api/server.ts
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
    console.warn(`WARN: loginctl enable-linger failed (${err.message}); the API will not survive full host reboot without it.`);
  }

  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", "--now", "scope-observability-api.service"]);
  run("systemctl", ["--user", "status", "scope-observability-api.service", "--no-pager"]);

  console.log(
    "\nDone. The Observability API is now a supervised systemd --user unit " +
      "(Restart=always) and will survive logout/container restart via linger.",
  );
}

main();
