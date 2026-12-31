#!/usr/bin/env node
/**
 * Installs/repairs the autonomous onboarding supervisor as a systemd --user service (Taiga SCOPE Task #687) — the same unit
 * shape, linger/daemon-reload/enable sequence and idempotence as the other scheduler setup scripts (scripts/setup-scan-scheduler.mjs), so there is one
 * supervision idiom for every background daemon. The process is a long-lived loop that stays alive while idle, honors the
 * maintenance fence and drains on SIGTERM; Restart=always is only a crash safety net, never the polling mechanism.
 *
 * Usage: node scripts/setup-onboarding-orchestrator.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const UNIT_DIR = path.join(os.homedir(), ".config", "systemd", "user");
const UNIT_PATH = path.join(UNIT_DIR, "scope-onboarding.service");

export function unitContents(nodeBin: string = process.execPath, appRoot: string = APP_ROOT): string {
  const preflight = path.join(appRoot, "node_modules", "tsx", "dist", "preflight.cjs");
  const loader = path.join(appRoot, "node_modules", "tsx", "dist", "loader.mjs");
  const tsx = `${nodeBin} --require ${preflight} --import file://${loader}`;
  return `[Unit]
Description=SCOPE Provider Onboarding Orchestrator (pool + maintenance lanes)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${appRoot}
Environment=NODE_ENV=production
ExecStart=${tsx} src/log-capture.ts onboarding-orchestrator scope-onboarding.service -- ${tsx} src/onboarding-orchestrator-run.ts --loop --interval-seconds 60
KillSignal=SIGTERM
TimeoutStopSec=120
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`;
}

function run(cmd: string, args: string[]): void {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const uid = os.userInfo().uid;
  execFileSync(cmd, args, {
    stdio: "inherit",
    env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${uid}/bus` },
  });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  mkdirSync(UNIT_DIR, { recursive: true });
  const next = unitContents();
  const prev = existsSync(UNIT_PATH) ? readFileSync(UNIT_PATH, "utf8") : null;
  if (prev !== next) { writeFileSync(UNIT_PATH, next); console.log(`Wrote ${UNIT_PATH}`); } else console.log(`${UNIT_PATH} already up to date`);
  try { run("loginctl", ["enable-linger", os.userInfo().username]); } catch (err) { console.warn(`WARN: enable-linger failed (${(err as Error).message})`); }
  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", "scope-onboarding.service"]);
  if (!process.argv.includes("--no-start")) run("systemctl", ["--user", "restart", "scope-onboarding.service"]);
  console.log("\nDone. scope-onboarding is a supervised systemd --user unit.");
}
