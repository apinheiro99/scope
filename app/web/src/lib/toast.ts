import type { SaveResult } from "./autosave.ts";

// The one notice of the app: a single message in the top right corner (components/ui/toaster.tsx draws it). A new message replaces the last one.
export type ToastTone = "busy" | "ok" | "error";
/** `visible` turns false before the words go, so they stay readable while the notice fades out. */
export type Toast = { message: string; tone: ToastTone; visible: boolean };

/** How long a notice stays. "Saving…" has no limit: its outcome replaces it. */
export const TOAST_MS = { ok: 2_500, error: 8_000 } as const;

let current: Toast | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function set(next: Toast | null): void {
  current = next;
  listeners.forEach((notify) => notify());
}

export function showToast(message: string, tone: ToastTone = "ok"): void {
  clearTimeout(timer);
  set({ message, tone, visible: true });
  if (tone !== "busy") timer = setTimeout(hideToast, TOAST_MS[tone]);
}

export function hideToast(): void {
  clearTimeout(timer);
  if (current) set({ ...current, visible: false });
}

export const currentToast = (): Toast | null => current;

export function subscribeToast(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Runs one save and says how it went. `what` starts the sentence: "Log settings saved". */
export async function saveWithToast<T>(what: string, save: () => Promise<SaveResult<T>>): Promise<SaveResult<T>> {
  showToast("Saving…", "busy");
  const result = await save().catch((e: unknown): SaveResult<T> => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }));
  if (result.ok) showToast(`${what} saved`);
  else showToast(`${what} not saved: ${result.reason}`, "error");
  return result;
}
