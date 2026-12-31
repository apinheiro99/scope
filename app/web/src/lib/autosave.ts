// Debounced autosave controller (Taiga SCOPE Task #738). Framework-free so the rules are testable without a browser:
// one named debounce, saves are serialized, and a response that was overtaken by a newer edit can never roll the UI back.
export const AUTOSAVE_DEBOUNCE_MS = 500;

export type AutosaveState = "idle" | "pending" | "saving" | "saved" | "error";
export type SaveResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface AutosaveOptions<T> {
  /** Sends the value to the server; the server stays authoritative and answers with the effective value or the rejection reason. */
  save: (value: T) => Promise<SaveResult<T>>;
  onState: (state: AutosaveState, reason?: string) => void;
  /** Called only for a response that is still the latest edit: the server's effective value. */
  onSaved: (effective: T) => void;
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createAutosave<T>(opts: AutosaveOptions<T>) {
  const debounceMs = opts.debounceMs ?? AUTOSAVE_DEBOUNCE_MS;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let editSeq = 0;
  let latest: T | undefined;
  let timer: unknown = null;
  let chain: Promise<void> = Promise.resolve();
  let cancelled = false; // hard cancel: nothing more is saved (explicit drop, not used by the cards)
  let disposed = false;  // the owner is gone: saves already owed still happen, but nobody is told about them

  function flush(): void {
    timer = null;
    const seq = editSeq;
    const value = latest as T;
    chain = chain.then(async () => {
      if (cancelled) return;
      if (!disposed) opts.onState("saving");
      const res = await opts.save(value);
      if (cancelled || disposed || seq !== editSeq) return; // overtaken by a newer edit (its own save reports) or the owner is unmounted (no state to update)
      if (res.ok) { opts.onSaved(res.value); opts.onState("saved"); } else opts.onState("error", res.reason);
    });
  }

  return {
    edit(value: T): void {
      if (disposed || cancelled) return;
      editSeq += 1;
      latest = value;
      if (timer !== null) clearTimer(timer);
      opts.onState("pending");
      timer = setTimer(flush, debounceMs);
    },
    /** The value being typed is not complete: drops the pending edit, and a response still in flight no longer reaches the form. */
    hold(): void {
      editSeq += 1;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    /** Resolves when every started save has settled (tests and unmount). */
    settled: (): Promise<void> => chain,
    /**
     * Teardown (unmount/navigation): a pending edit is NOT dropped. Its debounce is skipped and it is saved now, serialized behind any save already in
     * flight (that request cannot be recalled and completes normally); the owner receives no further callbacks. Exactly one save per pending edit:
     * with nothing pending it saves nothing, and calling it again is a no-op. Server rejection stays authoritative (an unmounted card can only drop the message).
     */
    dispose(): void {
      if (disposed || cancelled) return;
      disposed = true;
      if (timer !== null) { clearTimer(timer); flush(); }
    },
    /** Hard drop: discards a pending edit without saving it. Cards must use dispose(). */
    cancel(): void { cancelled = true; if (timer !== null) clearTimer(timer); timer = null; },
  };
}
