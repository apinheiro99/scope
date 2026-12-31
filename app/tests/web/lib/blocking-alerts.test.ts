// Run: node --import tsx --test tests/web/lib/blocking-alerts.test.ts
// PO 2026-12-27: anything that leaves SCOPE not working is one flashing list, on every page, naming what stopped and linking to the fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildBlockingAlerts, QUEUE_STUCK_AFTER_MS, type BlockingAlertsInput } from "../../../src/lib/operational/blocking-alerts.ts";
import { apiAlert, aiToolAlert } from "../../../web/src/lib/blocking-alerts.ts";

const NOW = Date.parse("2026-12-27T15:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

type Gmail = { updatedAt?: string | null; permission?: "none" | "organize"; failureClass?: string; startedAt?: string };
function gmail({ updatedAt = ago(1_000_000), permission = "organize", failureClass, startedAt = ago(500_000) }: Gmail = {}) {
  return {
    name: "gmail-intake",
    configured: { enabled: false, pollIntervalMinutes: 10, activeWindowStart: "00:00", activeWindowEnd: "23:59" },
    occurrence: { evaluatedAt: ago(0), evidenceState: "ok", latest: failureClass ? { status: "failed", failureClass, startedAt, scheduledFor: startedAt } : null },
    credential: { updatedAt, permission },
  } as unknown as BlockingAlertsInput["schedulers"][number];
}
const on = (moduleKey: string, operational = "idle") => ({ moduleKey, desired: "on", operational, attention: [] });
const input = (over: Partial<BlockingAlertsInput> = {}): BlockingAlertsInput => ({
  scopeState: "running", modules: [on("scan"), on("gmail-intake")], issues: [], schedulers: [gmail()], queue: { agent: "claude", items: [] }, nowMs: NOW, ...over,
});
const ids = (over: Partial<BlockingAlertsInput>) => buildBlockingAlerts(input(over)).map((a) => a.id);

test("nothing blocked: no alert", () => assert.deepEqual(buildBlockingAlerts(input()), []));

test("Gmail never authorized or rejected: email collection is named as stopped, with the renewal as the fix", () => {
  for (const entry of [gmail({ updatedAt: null, permission: "none" }), gmail({ failureClass: "auth_invalid_grant" })]) {
    const [alert, ...rest] = buildBlockingAlerts(input({ schedulers: [entry] }));
    assert.equal(rest.length, 0);
    assert.match(alert.what, /email collection/i);
    assert.equal(alert.renew, true);
    assert.equal(alert.href, "/observability/health?issue=email-intake");
  }
});

test("Gmail renewed after the failure: the alert is gone", () => {
  assert.deepEqual(ids({ schedulers: [gmail({ failureClass: "auth_invalid_grant", updatedAt: ago(100_000) })] }), []);
});

test("SCOPE stopped, workers down and scan turned off are alerts", () => {
  assert.deepEqual(ids({ scopeState: "stopped" }), ["scope-stopped"]);
  assert.deepEqual(ids({ modules: [on("scan", "stopped"), on("gmail-intake")] }), ["workers-down"]);
  assert.deepEqual(ids({ modules: [{ ...on("scan"), desired: "off" }, on("gmail-intake")] }), ["scan-off"]);
});

test("a Health error is an alert, an attention is not, and Gmail is listed once", () => {
  const issue = (id: string, severity: string) => ({ id, severity, title: `${id} failed`, impact: "x", actions: [] }) as unknown as BlockingAlertsInput["issues"][number];
  assert.deepEqual(ids({ issues: [issue("scan", "error"), issue("rank", "attention")] }), ["scan"]);
  assert.deepEqual(ids({ schedulers: [gmail({ failureClass: "auth_invalid_grant" })], issues: [issue("email-intake", "error")] }), ["email-intake"]);
});

test("AI queue: an item nobody takes is stuck; a fresh one or a running queue is not", () => {
  const item = (status: string, age: number, error: string | null = null) => ({ status, createdAt: ago(age), agent: "claude", error });
  const queue = (...items: ReturnType<typeof item>[]) => ({ queue: { agent: "claude", items } });
  assert.deepEqual(ids(queue(item("waiting", QUEUE_STUCK_AFTER_MS + 1))), ["queue-stuck"]);
  assert.deepEqual(ids(queue(item("waiting", 1_000))), []);
  assert.deepEqual(ids(queue(item("running", 1_000), item("waiting", QUEUE_STUCK_AFTER_MS + 1))), []);
});

test("selected AI not signed in: the newest finished item failed for that reason, and a later success clears it", () => {
  const item = (status: string, error: string | null = null, agent = "claude") => ({ status, createdAt: ago(1_000), agent, error });
  const failed = item("failed", "The CLI exited with an error — is it installed and authenticated?");
  assert.deepEqual(ids({ queue: { agent: "claude", items: [failed] } }), ["ai-sign-in"]);
  assert.deepEqual(ids({ queue: { agent: "claude", items: [item("done"), failed] } }), []);
  assert.deepEqual(ids({ queue: { agent: "codex", items: [failed] } }), []);
});

test("API down, host refused, database: named even though the data fetch failed", () => {
  const ok = { state: "ok", data: {} } as const;
  assert.equal(apiAlert("HTTP 500", { state: "error", reason: "HTTP 500" }).id, "api-down");
  assert.equal(apiAlert("observability API unreachable — x", { state: "unreachable", reason: "x" }).id, "api-down");
  assert.equal(apiAlert("HTTP 403", { state: "error", reason: "HTTP 403" }).id, "host-refused");
  assert.equal(apiAlert("HTTP 500", ok).id, "database");
  assert.equal(apiAlert("HTTP 503", ok).id, "maintenance");
});

test("selected AI tool: tunnel down or CLI missing alerts only for the tool in use", () => {
  const clis = [{ id: "claude", name: "Claude Code", installed: false }];
  assert.equal(aiToolAlert("chatgpt-tunnel", "off", null)?.id, "tunnel-down");
  assert.equal(aiToolAlert("chatgpt-tunnel", "on", null), null);
  assert.equal(aiToolAlert("claude", null, clis)?.id, "ai-missing");
  assert.equal(aiToolAlert("claude", "off", [{ ...clis[0], installed: true }]), null);
});

const web = (p: string) => readFileSync(join(import.meta.dirname, "..", "..", "..", "web", "src", p), "utf8");

test("one banner on every page, flashing strong red at 2 per second (never above 3)", () => {
  const shell = web("components/app-shell.tsx");
  assert.equal([...shell.matchAll(/<BlockingAlerts\b/g)].length, 1);
  const css = web("app/globals.css");
  const period = Number(/animation:\s*scope-alert-flash\s+([\d.]+)s\s+steps\(1[^)]*\)\s+infinite/.exec(css)?.[1]);
  assert.equal(1 / period, 2);
  assert.match(css, /@keyframes scope-alert-flash/);
});

// Staging 2026-12-28: a sticky banner sat over the section tabs and the clicks never reached them.
test("the banner is part of the page: it never floats over the navigation", () => {
  const classes = /className="(scope-alert[^"]*)"/.exec(web("components/app-chrome/blocking-alerts.tsx"))?.[1] ?? "";
  assert.match(classes, /^scope-alert/);
  assert.doesNotMatch(classes, /sticky|fixed|absolute/);
});
