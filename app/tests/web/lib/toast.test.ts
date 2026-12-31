// The app's one notice: a single message, "Saving…" stays until its outcome, and the words stay while it fades out.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { currentToast, saveWithToast, showToast, subscribeToast, TOAST_MS } from "../../../web/src/lib/toast.ts";

test("a notice hides by itself and keeps its words while it fades", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let told = 0;
    const stop = subscribeToast(() => { told += 1; });
    showToast("Log settings saved");
    assert.deepEqual(currentToast(), { message: "Log settings saved", tone: "ok", visible: true });
    mock.timers.tick(TOAST_MS.ok);
    assert.deepEqual(currentToast(), { message: "Log settings saved", tone: "ok", visible: false });
    assert.equal(told, 2);
    stop();
  } finally { mock.timers.reset(); }
});

test("the timer of a replaced notice does not hide the new one", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    showToast("first");
    mock.timers.tick(TOAST_MS.ok - 1);
    showToast("Saving…", "busy");
    mock.timers.tick(60_000);
    assert.deepEqual(currentToast(), { message: "Saving…", tone: "busy", visible: true });
  } finally { mock.timers.reset(); }
});

test("a save says Saving…, then its outcome; a refused or failed one gives the reason", async () => {
  let finish!: (v: { ok: true; value: number }) => void;
  const saving = saveWithToast("Cadence", () => new Promise<{ ok: true; value: number }>((r) => { finish = r; }));
  assert.equal(currentToast()?.message, "Saving…");
  finish({ ok: true, value: 1 });
  assert.deepEqual(await saving, { ok: true, value: 1 });
  assert.equal(currentToast()?.message, "Cadence saved");

  await saveWithToast("Cadence", async () => ({ ok: false, reason: "must be 1 or more" }));
  assert.deepEqual([currentToast()?.message, currentToast()?.tone], ["Cadence not saved: must be 1 or more", "error"]);

  const thrown = await saveWithToast("Cadence", async () => { throw new Error("offline"); });
  assert.deepEqual(thrown, { ok: false, reason: "offline" });
  assert.equal(currentToast()?.message, "Cadence not saved: offline");
  showToast("done", "busy"); // leaves no timer behind
});
