"use client";

// "Renew email access" (Story #43, ADR-0042): the ONE supported way to renew the Gmail
// permission. The user opens Google in a new tab, allows the access, copies the
// address the browser ends up on (a localhost page that is not expected to load), and
// pastes it here. The server parses and validates it; nothing secret reaches the browser.
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import { useCallback, useEffect, useState } from "react";
import { DialogShell } from "@/components/ui/dialog-shell";
import { startGmailOAuth, completeGmailOAuth } from "@/lib/observability";
import { describeOAuthResult, needsFreshLink, outcomeCode, quickCheckAddress, OAUTH_RESULT_OK, OAUTH_RESULT_STORED_UNVERIFIED, type OAuthResultView } from "@/lib/gmail-oauth-result";

type Phase = { kind: "starting" } | { kind: "ready"; url: string } | { kind: "unavailable"; view: OAuthResultView };

export function RenewAccessDialog({ onClose, onFinished }: { onClose: () => void; onFinished: (view: OAuthResultView) => void }) {
  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [address, setAddress] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<OAuthResultView | null>(null);
  const [copied, setCopied] = useState(false);

  const begin = useCallback(async () => {
    setPhase({ kind: "starting" });
    setAddress("");
    setProblem(null);
    const result = await startGmailOAuth();
    if (result.state === "ok") {
      setPhase({ kind: "ready", url: result.data.authorizationUrl });
      return;
    }
    const code = result.state === "error" ? result.reason : "network";
    setPhase({ kind: "unavailable", view: describeOAuthResult(code) ?? describeOAuthResult("unknown")! });
  }, []);

  useEffect(() => {
    void begin();
  }, [begin]);

  const hint = quickCheckAddress(address);

  async function complete() {
    setSubmitting(true);
    setProblem(null);
    const outcome = await completeGmailOAuth(address);
    const code = outcomeCode(outcome);
    const view = describeOAuthResult(code)!;
    setSubmitting(false);
    if (code === OAUTH_RESULT_OK || code === OAUTH_RESULT_STORED_UNVERIFIED) {
      onFinished(view);
      onClose();
      return;
    }
    setProblem(view);
    if (needsFreshLink(code)) setPhase({ kind: "unavailable", view });
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <DialogShell title="Renew email access" onClose={onClose} maxWidthClassName="max-w-lg">
      <p className="text-sm text-dash-fg">SCOPE needs your permission to read your Gmail and move the emails it has read into the &quot;Scope&quot; folder. It takes about a minute and you never need a terminal.</p>

      {phase.kind === "starting" && <p className="mt-4 text-sm text-dash-muted">Preparing the Google link…</p>}

      {phase.kind === "unavailable" && (
        <Card role="alert" data-testid="renew-problem" className="mt-4 px-4 py-3">
          <p className="text-sm font-semibold text-dash-error">{phase.view.title}</p>
          <p className="mt-1 text-xs text-dash-muted">{phase.view.body}</p>
          {phase.view.title !== describeOAuthResult("client_not_configured")!.title && (
            <Button onClick={begin} variant="primary" size="sm" className="mt-3">Start again</Button>
          )}
        </Card>
      )}

      {phase.kind === "ready" && (
        <>
          <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm text-dash-fg">
            <li>
              Click <strong>Open Google authorization</strong>. A new tab opens on Google.
            </li>
            <li>Sign in and allow SCOPE to <strong>read your email and change its labels</strong>. Google describes this as reading, composing and sending; SCOPE only reads and moves emails, and never sends or deletes any.</li>
            <li>
              Google then opens an address that starts with <code>http://localhost</code>: <strong>that page will not load, which is
              expected, so copy its full address from the address bar.</strong>
            </li>
            <li>Come back here, paste it below and click <strong>Complete renewal</strong>.</li>
          </ol>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <a
              href={phase.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="open-google-authorization"
              className={buttonVariants({ variant: "primary", size: "sm" })}
            >
              Open Google authorization
            </a>
            <button type="button" onClick={() => copyLink(phase.url)} className="text-xs text-dash-muted underline hover:text-dash-fg">
              {copied ? "Link copied" : "Copy authorization link"}
            </button>
          </div>

          <label htmlFor="renew-address" className="mt-5 block text-xs font-medium text-dash-fg">Paste the full address here</label>
          <textarea
            id="renew-address"
            data-testid="renew-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            rows={3}
            spellCheck={false}
            autoComplete="off"
            placeholder="http://localhost/?state=…"
            className="mt-1 w-full rounded-md border border-dash-border px-3 py-2 font-mono text-xs text-dash-fg"
          />
          {hint && !problem && <p data-testid="renew-hint" className="mt-1 text-xs text-dash-muted">{hint}</p>}
          {problem && (
            <Card role="alert" data-testid="renew-problem" className="mt-2 px-3 py-2">
              <p className="text-xs font-semibold text-dash-error">{problem.title}</p>
              <p className="mt-0.5 text-xs text-dash-muted">{problem.body}</p>
            </Card>
          )}

          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={onClose} variant="outline" size="sm">Cancel</Button>
            <Button
              data-testid="complete-renewal"
              onClick={complete}
              disabled={submitting || !address.trim()}
              variant="primary" size="sm"
            >
              {submitting ? "Completing…" : "Complete renewal"}
            </Button>
          </div>
        </>
      )}
    </DialogShell>
  );
}
