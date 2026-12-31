// Taiga SCOPE Task #738: the debounced autosave rules (one named debounce, serialized saves, a stale response never rolls the UI back)
// and the source contract of the Onboarding observability Config card (no Save button, no localStorage, server-authoritative).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { AUTOSAVE_DEBOUNCE_MS, createAutosave, type AutosaveState, type SaveResult } from "../../../web/src/lib/autosave.ts";

const WEB = new URL("../../../web/", import.meta.url);
const req = createRequire(new URL("package.json", WEB));
void req;
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const card = strip(readFileSync(new URL("src/components/observability/onboarding/metrics-settings.tsx", WEB), "utf8"));
const maint = readFileSync(new URL("src/lib/maintenance.ts", WEB), "utf8");

/** Manual clock: timers fire only when the test advances time. */
function harness(save: (v: number) => Promise<SaveResult<number>>) {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  const log: string[] = [];
  const saved: number[] = [];
  const a = createAutosave<number>({
    save,
    onState: (s: AutosaveState, why?: string) => log.push(why ? `${s}:${why}` : s),
    onSaved: (v) => saved.push(v),
    setTimer: (fn, ms) => { timers.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (h) => { timers.delete(h as number); },
  });
  const advance = (ms: number) => { now += ms; for (const [k, t] of [...timers]) if (t.at <= now) { timers.delete(k); t.fn(); } };
  return { a, advance, log, saved };
}

test("the debounce is the named 500 ms and one burst of edits sends exactly one save with the last value", async () => {
  assert.equal(AUTOSAVE_DEBOUNCE_MS, 500);
  const sent: number[] = [];
  const h = harness(async (v) => { sent.push(v); return { ok: true, value: v }; });
  h.a.edit(1); h.advance(499); h.a.edit(2); h.advance(499); assert.deepEqual(sent, [], "nothing is sent before 500 ms of quiet");
  h.advance(1); await h.a.settled();
  assert.deepEqual(sent, [2]);
  assert.deepEqual(h.log, ["pending", "pending", "saving", "saved"]);
  assert.deepEqual(h.saved, [2]);
});

test("a rejected save shows the server reason as an error, never as saved, and applies nothing", async () => {
  const h = harness(async () => ({ ok: false, reason: "retention must satisfy detailedDays <= hourlyDays <= laneProviderDays" }));
  h.a.edit(9); h.advance(500); await h.a.settled();
  assert.equal(h.log.at(-1), "error:retention must satisfy detailedDays <= hourlyDays <= laneProviderDays");
  assert.ok(!h.log.includes("saved"));
  assert.deepEqual(h.saved, []);
});

test("a save response overtaken by a newer edit cannot overwrite it or flip the state back", async () => {
  let release!: (r: SaveResult<number>) => void;
  const calls: number[] = [];
  const h = harness((v) => { calls.push(v); return calls.length === 1 ? new Promise((r) => { release = r; }) : Promise.resolve({ ok: true, value: v }); });
  h.a.edit(1); h.advance(500);            // save(1) in flight
  await new Promise((r) => setTimeout(r, 0)); // let the first save start
  h.a.edit(2);                            // newer edit while it is in flight
  release({ ok: true, value: 1 });        // the old response arrives late
  await Promise.resolve();
  assert.deepEqual(h.saved, [], "the stale response is not applied to the UI");
  assert.notEqual(h.log.at(-1), "saved", "and does not report saved over the newer edit");
  h.advance(500); await h.a.settled();
  assert.deepEqual(calls, [1, 2], "saves are serialized, the newer value is saved after the older one");
  assert.deepEqual(h.saved, [2]);
  assert.equal(h.log.at(-1), "saved");
});

test("hold() drops the pending edit and keeps a late response away from what is being typed; the next edit saves", async () => {
  const sent: number[] = [];
  let release!: (r: SaveResult<number>) => void;
  const h = harness((v) => { sent.push(v); return sent.length === 1 ? new Promise((r) => { release = r; }) : Promise.resolve({ ok: true, value: v }); });
  h.a.edit(1); h.advance(500); await new Promise((r) => setTimeout(r, 0)); // save(1) in flight
  h.a.hold();                                                             // the field was emptied
  release({ ok: true, value: 1 }); await h.a.settled();
  assert.deepEqual(h.saved, []);
  h.a.edit(2); h.a.hold(); h.advance(1000); await h.a.settled();
  assert.deepEqual(sent, [1], "the incomplete value is not sent");
  h.a.edit(3); h.advance(500); await h.a.settled();
  assert.deepEqual([sent, h.saved], [[1, 3], [3]]);
});

test("cancel() is the explicit hard drop (the cards do not use it on unmount: see dispose below)", async () => {
  const sent: number[] = [];
  const h = harness(async (v) => { sent.push(v); return { ok: true, value: v }; });
  h.a.edit(5); h.a.cancel(); h.advance(1000); await h.a.settled();
  assert.deepEqual(sent, []);
});

test("card source contract: server settings only, the shared autosave, no Save button, no localStorage", () => {
  assert.match(card, /fetchSystemSettings\(\)/);
  assert.match(card, /saveOnboardingObservability\(/);
  assert.match(card, /useAutosave</);
  assert.doesNotMatch(card, /localStorage|sessionStorage|<button/i);
  for (const k of ["interval", "detailed", "hourly", "lane"]) assert.ok(card.includes(`obs-\${f.key}`) && card.includes(`${k}:`), `field ${k}`);
});

test("the web client reuses GET/PATCH /system/settings: no second endpoint", () => {
  assert.match(maint, /call<SystemSettings>\("PATCH", "\/system\/settings", \{ onboardingObservability: block \}\)/);
  assert.doesNotMatch(maint, /observability\/settings|onboarding\/observability/);
});

// ---- Task #745 (Issue #743): teardown must not lose a pending edit ------------------------------------------------------------------

test("dispose() before the debounce fires saves the pending edit exactly once, now, and tells the unmounted owner nothing", async () => {
  const sent: number[] = [];
  const h = harness(async (v) => { sent.push(v); return { ok: true, value: v }; });
  h.a.edit(1); h.a.edit(2); h.advance(100); // typed, then the card unmounts well inside the 500 ms window
  h.a.dispose(); await h.a.settled();
  assert.deepEqual(sent, [2], "the latest pending value is saved once, without waiting for the debounce");
  assert.deepEqual(h.log, ["pending", "pending"], "no saving/saved/error callbacks after the owner is gone");
  assert.deepEqual(h.saved, []);
  h.advance(5000); await h.a.settled();
  assert.deepEqual(sent, [2], "the cleared debounce never fires a duplicate write");
  h.a.dispose(); await h.a.settled();
  assert.deepEqual(sent, [2], "a second dispose is a no-op");
});

test("dispose() with nothing pending saves nothing", async () => {
  const sent: number[] = [];
  const h = harness(async (v) => { sent.push(v); return { ok: true, value: v }; });
  h.a.dispose(); await h.a.settled();
  assert.deepEqual(sent, []);
  h.a.edit(9); h.advance(1000); await h.a.settled();
  assert.deepEqual(sent, [], "an edit after dispose is ignored (the owner is gone)");
});

test("dispose() after the debounce already fired does not write twice and the in-flight request completes", async () => {
  let release!: (r: SaveResult<number>) => void;
  const sent: number[] = [];
  const h = harness((v) => { sent.push(v); return new Promise((r) => { release = r; }); });
  h.a.edit(3); h.advance(500);                       // save(3) is in flight
  await new Promise((r) => setTimeout(r, 0));
  h.a.dispose();                                     // unmount while the request is out
  release({ ok: true, value: 3 }); await h.a.settled();
  assert.deepEqual(sent, [3], "exactly one write: the in-flight one");
  assert.deepEqual(h.saved, [], "its response is not applied to an unmounted owner");
  assert.ok(!h.log.includes("saved") && !h.log.includes("error"), "no state callback after dispose");
});

test("dispose() with a save in flight AND a newer pending edit: both are written, serialized, the stale response never applied", async () => {
  let release!: (r: SaveResult<number>) => void;
  const sent: number[] = [];
  const h = harness((v) => { sent.push(v); return sent.length === 1 ? new Promise((r) => { release = r; }) : Promise.resolve({ ok: true, value: v }); });
  h.a.edit(1); h.advance(500); await new Promise((r) => setTimeout(r, 0)); // save(1) in flight
  h.a.edit(2); h.a.dispose();                        // newer pending edit, then unmount
  assert.deepEqual(sent, [1], "the newer edit waits behind the in-flight request (serialized)");
  release({ ok: true, value: 1 }); await h.a.settled();
  assert.deepEqual(sent, [1, 2], "then the newer value is written once");
  assert.deepEqual(h.saved, [], "no response is applied after dispose");
});

test("a server rejection after dispose is swallowed (authoritative, but nobody is mounted to show it) and never throws", async () => {
  const h = harness(async () => ({ ok: false, reason: "interval must be 1..60" }));
  h.a.edit(99); h.a.dispose();
  await assert.doesNotReject(h.a.settled());
  assert.deepEqual(h.saved, []);
  assert.ok(!h.log.some((l) => l.startsWith("error")), "the unmounted owner gets no error callback");
});

test("the shared hook tears down with dispose(), not the dropping cancel()", () => {
  const hook = strip(readFileSync(new URL("src/lib/use-autosave.ts", WEB), "utf8"));
  assert.match(hook, /autosave\.dispose\(\)/);
  assert.doesNotMatch(hook, /\.cancel\(\)/);
});
