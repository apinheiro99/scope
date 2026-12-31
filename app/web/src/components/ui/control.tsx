import type { InputHTMLAttributes, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

// Governed form controls (Task #883, docs/ARCHITECTURE.md#web-design-system "Form controls").
// The ONE place a page gets a select/input/textarea from. Colors come from the
// --control-* tokens (styles/tokens.css) and the global base layer, never from
// palette utilities, so a token change recolors every
// control and the native option popups.
const base =
  "rounded-md border bg-[var(--control-bg)] px-2 py-1 text-xs text-[var(--control-fg)] transition-colors";

export function Select({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(base, className)} {...props} />;
}

export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(base, className)} {...props} />;
}

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(base, className)} {...props} />;
}

/** Class string for the rare element that cannot render the component (e.g. a library-owned input). */
export const CONTROL_CLASS = base;
