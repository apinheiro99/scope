// Confirmation gate for the Today "Mark applied" action. Node-free and
// framework-free on purpose (see status-alias.mjs / src/postings/url-key.mjs) so it can be
// imported straight into a node --test file with no TS runner and no DOM.
//
// The Today card used to let "Applied" fire a real status write on a single
// bare click, indistinguishable from Review/Skip — see the audit at
// /scope/temp/scope_today_screen_audit_for_gpt.md. This gate is the fix:
// nothing writes until confirmFn (window.confirm in the browser) returns true.

export function markAppliedMessage(company, role) {
  return `Mark "${role}" at ${company} as Applied?\n\nThis records a real status change — the role leaves "Awaiting your decision".`;
}

export function confirmMarkApplied(company, role, confirmFn) {
  return confirmFn(markAppliedMessage(company, role));
}
