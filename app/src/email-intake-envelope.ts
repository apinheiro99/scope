// src/email-intake-envelope.ts — the intake envelope Email Intake hands to the
// Unified Intake Queue (ADR-0043 arrow A1, ADR-0044). Taiga SCOPE Story #191.
// One envelope per Gmail message; the 1->N split into opportunities is Opportunity
// Extraction's job. The payload is the decoded message, complete (all links, not
// only the ones the legacy parser will use), so a message truncated by a parser
// rule stays traceable and re-extractable. Shared by the collector and the
// extraction side; neither imports the other.
import type { NewIntakeItem } from "./intake-queue-store.ts";

export const EMAIL_COLLECTOR = "gmail-intake@1";
export const EMAIL_ENVELOPE_CONTENT_TYPE = "application/vnd.scope.gmail-message+json";

/**
 * One `<a>` of the message's HTML in document order (Story #270). `text` is the visible anchor text; `before`
 * holds up to three text lines that precede the anchor (the "Company / Location" lines of a digest row), so a
 * parser can pair a link with its own job instead of guessing by position. Absent on envelopes collected before.
 */
export interface EmailAnchor {
  href: string;
  text: string;
  before: string[];
  /** The text of each element inside the anchor, when the message lays a row out in cells. */
  cells?: string[];
}

export interface EmailEnvelopePayload {
  messageId: string;
  subject: string;
  from: string;
  senderDomain: string;
  date: string;
  labelIds: string[];
  bodyText: string;
  links: string[];
  anchors?: EmailAnchor[];
}

/** `date` is the raw Date header; null when it does not parse. */
function originTimestamp(date: string): string | null {
  const t = Date.parse(date);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function buildEmailQueueItem(payload: EmailEnvelopePayload, providerHint: string): NewIntakeItem {
  return {
    sourceKind: "email",
    originRef: payload.messageId,
    providerHint,
    collector: EMAIL_COLLECTOR,
    originTimestamp: originTimestamp(payload.date),
    contentType: EMAIL_ENVELOPE_CONTENT_TYPE,
    payload: JSON.stringify(payload),
  };
}

export function parseEmailEnvelope(item: { payload?: string | null; contentType: string }): EmailEnvelopePayload {
  if (item.contentType !== EMAIL_ENVELOPE_CONTENT_TYPE) throw new Error(`unexpected email envelope content type: ${item.contentType}`);
  if (item.payload == null) throw new Error("email envelope has no inline payload");
  return JSON.parse(item.payload) as EmailEnvelopePayload;
}

export function unescapeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}
