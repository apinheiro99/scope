"use client";

import { useEffect, useMemo, useRef } from "react";
import { createAutosave, type SaveResult } from "./autosave.ts";
import { saveWithToast } from "./toast.ts";

/**
 * How every setting is saved: 500 ms after the last change, with the outcome in the corner notice. Leaving the screen saves what is pending.
 * `onSaved` receives what the server stored, unless a newer edit was made meanwhile.
 */
export function useAutosave<T>(what: string, save: (value: T) => Promise<SaveResult<T>>, onSaved?: (effective: T) => void) {
  const latest = useRef({ what, save, onSaved });
  useEffect(() => { latest.current = { what, save, onSaved }; });
  const controller = useRef<ReturnType<typeof createAutosave<T>> | null>(null);
  useEffect(() => {
    const autosave = createAutosave<T>({
      save: (value) => saveWithToast(latest.current.what, () => latest.current.save(value)),
      onState: () => undefined,
      onSaved: (effective) => latest.current.onSaved?.(effective),
    });
    controller.current = autosave;
    return () => autosave.dispose();
  }, []);
  return useMemo(() => ({
    edit: (value: T) => controller.current?.edit(value),
    /** The form is incomplete for now: nothing is sent until the next edit. */
    hold: () => controller.current?.hold(),
  }), []);
}
