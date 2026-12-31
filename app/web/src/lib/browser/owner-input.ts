// Turns what the owner does on the Browser screen into what the browser process is told.
type Keystroke = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** The key to press, or null when the hidden text box must produce the text (letters, accents, paste). */
export function keyFor({ key, ctrlKey, metaKey, altKey, shiftKey }: Keystroke): string | null {
  if (["Control", "Meta", "Alt", "AltGraph", "Shift", "CapsLock", "Dead", "Process", "Unidentified"].includes(key)) return null;
  const printable = [...key].length === 1;
  const command = (ctrlKey || metaKey) && !(ctrlKey && altKey);
  if (printable && !command) return null;
  if (command && key.toLowerCase() === "v") return null;
  return [command && "Control", altKey && !command && "Alt", shiftKey && "Shift", key].filter(Boolean).join("+");
}

export function pointOnPage(
  at: { clientX: number; clientY: number },
  shown: { left: number; top: number; width: number; height: number },
  page: { width: number; height: number },
): { x: number; y: number } {
  return {
    x: Math.round(((at.clientX - shown.left) * page.width) / shown.width),
    y: Math.round(((at.clientY - shown.top) * page.height) / shown.height),
  };
}

export function addressFor(typed: string): string | null {
  const address = typed.trim();
  if (!address) return null;
  return /^https?:\/\//i.test(address) ? address : `https://${address}`;
}
