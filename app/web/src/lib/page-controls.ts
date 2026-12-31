// GENERATED MIRROR of src/lib/operational/page-controls.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
/// <reference lib="dom" />
// What an AI may see and press on a web page: the rules shared by the panel browser (src/browser) and the apply flow (web).

/** A control that finishes and sends an application: only the person presses it. */
export const SUBMIT_RX = /\b(submit|send application|finish( application)?|complete application|apply (and|&) submit|enviar|finalizar)\b/i;

/** Fields whose value never leaves the page: passwords, one-time codes and card data. */
export const SENSITIVE_FIELDS =
  'input[type="password"], input[autocomplete*="password"], input[autocomplete="one-time-code"], input[autocomplete^="cc-"], input[name*="passw" i], input[id*="passw" i]';

/**
 * Runs inside the page: tags each visible control with `data-co-ref` and describes it, one per line.
 * Playwright sends this function's source to the page, so it cannot use anything outside itself, named inner functions included.
 */
export function listControls({ prefix, limit, sensitive }: { prefix: string; limit: number; sensitive: string }): { text: string; n: number } {
  const selector =
    'a, button, input, textarea, select, [role="button"], [role="link"], [role="combobox"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], [role="tab"], [contenteditable="true"]';
  document.querySelectorAll("[data-co-ref]").forEach((old) => old.removeAttribute("data-co-ref"));
  const lines: string[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLInputElement>(selector))) {
    if (lines.length >= limit) break;
    const box = el.getBoundingClientRect();
    // A file input is usually hidden behind a styled button, and attaching needs it.
    if (!el.matches('input[type="file"]') && (el.offsetParent === null || box.width <= 2 || box.height <= 2)) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.type || "").toLowerCase();
    const secret = el.matches(sensitive);
    const label = (el.getAttribute("aria-label") || el.placeholder || el.labels?.[0]?.textContent || el.textContent || (secret ? "" : el.value) || el.name || "")
      .replace(/\s+/g, " ").trim().slice(0, 80);
    const role = el.getAttribute("role") || tag;
    const kind = tag === "input" ? type || "text" : tag === "a" ? "link" : tag === "select" || tag === "textarea" ? tag : role;
    const ref = `${prefix}${lines.length}`;
    el.setAttribute("data-co-ref", ref);
    let line = `[${ref}] ${kind} "${label}"`;
    if (tag === "select") {
      const select = el as unknown as HTMLSelectElement;
      line += ` selected "${select.selectedOptions[0]?.text ?? ""}" options: ${Array.from(select.options).slice(0, 30).map((o) => o.text.trim()).join(" | ")}`;
    } else if (type === "checkbox" || type === "radio") {
      if (el.checked) line += " checked";
    } else if ((tag === "textarea" || (tag === "input" && !["submit", "button", "reset", "file"].includes(type))) && el.value) {
      line += secret ? " (filled)" : ` value="${el.value.replace(/\s+/g, " ").slice(0, 80)}"`;
    }
    lines.push(line);
  }
  return { text: lines.join("\n"), n: lines.length };
}
