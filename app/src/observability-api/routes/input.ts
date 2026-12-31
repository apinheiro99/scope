// input.ts — reads the values of a request and refuses a wrong one with 400.
import { ActionError } from "../../lib/action-error.ts";

export function objectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ActionError(400, "a JSON object body is required");
  return body as Record<string, unknown>;
}

/** A whole number written in digits only: "12abc", -1 and 1.5 are refused. */
export function wholeNumber(value: unknown, name: string): number {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) throw new ActionError(400, `${name} must be a whole number`);
  return Number(text);
}

export function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ActionError(400, `${name} must be text`);
  return value;
}

export function textList(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new ActionError(400, `${name} must be a list of text`);
  return value as string[];
}
