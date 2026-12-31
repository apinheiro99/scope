"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { ArrowLeft, ArrowRight, Plus, RotateCw, X } from "lucide-react";
import { Card, ErrorState, PageHeader } from "@/components/scope-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/control";
import { cn } from "@/lib/cn";
import { addressFor, keyFor, pointOnPage } from "@/lib/browser/owner-input";
// Types only: the shapes are owned by the browser process, and nothing of it reaches the web bundle.
import type { Frame, MouseButton, OwnerInput, TabInfo } from "../../../../src/browser/protocol";

const BUTTONS: MouseButton[] = ["left", "middle", "right"];

/** Pointer moves and scrolling arrive faster than they can be sent; only the newest move and the summed scroll matter. */
function merged(waiting: OwnerInput | undefined, next: OwnerInput): OwnerInput {
  return waiting?.type === "wheel" && next.type === "wheel" ? { ...next, dx: waiting.dx + next.dx, dy: waiting.dy + next.dy } : next;
}

function useOwnerInput(onError: (reason: string) => void) {
  const queue = useRef(Promise.resolve());
  const waiting = useRef(new Map<string, OwnerInput>());
  return useCallback((input: OwnerInput) => {
    const kind = input.type === "wheel" || (input.type === "mouse" && input.action === "move") ? input.type : null;
    if (kind) {
      const queued = waiting.current.has(kind);
      waiting.current.set(kind, merged(waiting.current.get(kind), input));
      if (queued) return;
    }
    // One at a time: clicks and keys must arrive in the order they happened.
    queue.current = queue.current.then(async () => {
      const body = kind ? waiting.current.get(kind)! : input;
      if (kind) waiting.current.delete(kind);
      const res = await fetch("/api/browser/input", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) onError(((await res.json()) as { reason?: string; error?: string }).reason ?? "the browser refused that");
    }).catch(() => onError("the browser is not reachable"));
  }, [onError]);
}

function useBrowserStream() {
  const [frame, setFrame] = useState<Frame>();
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [question, setQuestion] = useState<string>();
  const [connected, setConnected] = useState(true);
  useEffect(() => {
    let events: EventSource;
    let retry: ReturnType<typeof setTimeout>;
    const connect = () => {
      events = new EventSource("/api/browser/events");
      events.addEventListener("frame", (e) => { setConnected(true); setFrame(JSON.parse((e as MessageEvent).data)); });
      events.addEventListener("state", (e) => {
        const state: { tabs: TabInfo[]; question?: string } = JSON.parse((e as MessageEvent).data);
        setConnected(true);
        setTabs(state.tabs);
        setQuestion(state.question);
      });
      events.onerror = () => {
        setConnected(false);
        // EventSource retries a dropped stream by itself, but gives up on an error answer.
        if (events.readyState === EventSource.CLOSED) retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => { clearTimeout(retry); events.close(); };
  }, []);
  return { frame, tabs, question, connected };
}

export function BrowserView() {
  const { frame, tabs, question, connected } = useBrowserStream();
  const [error, setError] = useState<string>();
  const send = useOwnerInput(setError);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const current = tabs.find((t) => t.active)?.url ?? "";

  const nav = (input: OwnerInput) => { setError(undefined); send(input); };

  const go = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const url = addressFor(String(new FormData(event.currentTarget).get("address") ?? ""));
    if (url) nav({ type: "nav", action: "goto", url });
  };

  // Mouse events, not pointer events: they carry the click count a double click needs.
  const mouse = (action: "move" | "down" | "up") => (e: MouseEvent<HTMLImageElement>) => {
    e.preventDefault();
    if (!frame) return;
    if (action === "down") keyboard.current?.focus({ preventScroll: true });
    const at = pointOnPage(e, e.currentTarget.getBoundingClientRect(), frame);
    send({ type: "mouse", action, ...at, ...(action !== "move" && { button: BUTTONS[e.button] ?? "left", clicks: Math.min(Math.max(e.detail, 1), 3) }) });
  };

  // React's wheel listener is passive: only a native one can keep the panel from scrolling along with the page.
  const screen = useCallback((img: HTMLImageElement) => {
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const size = { width: Number(img.dataset.width), height: Number(img.dataset.height) };
      send({ type: "wheel", ...pointOnPage(e, img.getBoundingClientRect(), size), dx: e.deltaX, dy: e.deltaY });
    };
    img.addEventListener("wheel", wheel, { passive: false });
    return () => img.removeEventListener("wheel", wheel);
  }, [send]);

  const flush = (box: HTMLTextAreaElement) => {
    if (box.value) send({ type: "text", text: box.value });
    box.value = "";
  };

  return (
    <div className="mx-auto max-w-[1600px] px-6 py-10">
      <PageHeader title="Browser" subtitle="SCOPE's own Chrome. Sign in to sites here; the sign-in stays. The assistant waits while you are using it." />

      <div className="mt-4 flex flex-wrap items-center gap-1">
        {tabs.map((t) => (
          <span key={t.index} className={cn("flex max-w-56 items-center rounded-md border border-border", t.active && "bg-surface-hover")}>
            <button type="button" className="min-w-0 cursor-pointer truncate px-2 py-1 text-xs" title={t.url} onClick={() => nav({ type: "nav", action: "tab", index: t.index })}>
              {t.title || t.url || "New tab"}
            </button>
            {t.active && (
              <Button variant="ghost" size="icon" aria-label="Close tab" onClick={() => nav({ type: "nav", action: "closetab" })}><X className="size-3" /></Button>
            )}
          </span>
        ))}
        <Button variant="ghost" size="icon" aria-label="New tab" onClick={() => nav({ type: "nav", action: "newtab" })}><Plus className="size-4" /></Button>
      </div>

      <form className="mt-2 flex items-center gap-1" onSubmit={go}>
        <Button variant="ghost" size="icon" aria-label="Back" onClick={() => nav({ type: "nav", action: "back" })}><ArrowLeft className="size-4" /></Button>
        <Button variant="ghost" size="icon" aria-label="Forward" onClick={() => nav({ type: "nav", action: "forward" })}><ArrowRight className="size-4" /></Button>
        <Button variant="ghost" size="icon" aria-label="Reload" onClick={() => nav({ type: "nav", action: "reload" })}><RotateCw className="size-4" /></Button>
        {/* Remounted when the page changes, so the field follows the browser and still takes typing. */}
        <Input key={current} name="address" aria-label="Address" defaultValue={current} placeholder="Address" className="flex-1 text-sm" />
        <Button type="submit" size="sm" variant="outline">Go</Button>
      </form>

      {!connected && <div className="mt-3"><ErrorState reason="The browser is not running." /></div>}
      {error && <div className="mt-3"><ErrorState reason={error} /></div>}
      {question && (
        <Card role="status" className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 text-sm"><strong>The assistant asks:</strong> {question}</p>
          <Button size="sm" onClick={() => nav({ type: "answered" })}>Done, continue</Button>
        </Card>
      )}

      <Card className="relative mt-3 overflow-hidden p-0">
        {frame ? (
          // eslint-disable-next-line @next/next/no-img-element -- a live stream of data URLs, nothing for next/image to optimise
          <img
            ref={screen}
            data-width={frame.width}
            data-height={frame.height}
            alt="The page open in SCOPE's browser"
            src={`data:image/jpeg;base64,${frame.image}`}
            className="block w-full touch-none select-none"
            draggable={false}
            onMouseDown={mouse("down")}
            onMouseUp={mouse("up")}
            onMouseMove={mouse("move")}
            onContextMenu={(e) => e.preventDefault()}
          />
        ) : (
          <p className="px-6 py-12 text-center text-sm text-muted">Opening the browser…</p>
        )}
        <textarea
          ref={keyboard}
          aria-label="Keyboard for the page"
          className="absolute left-0 top-0 h-px w-px resize-none opacity-0"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          onKeyDown={(e) => {
            const key = e.nativeEvent.isComposing ? null : keyFor(e);
            if (!key) return;
            e.preventDefault();
            send({ type: "key", key });
          }}
          onInput={(e) => { if (!(e.nativeEvent as InputEvent).isComposing) flush(e.currentTarget); }}
          onCompositionEnd={(e) => flush(e.currentTarget)}
          onPaste={(e) => {
            e.preventDefault();
            send({ type: "paste", text: e.clipboardData.getData("text") });
          }}
        />
      </Card>
    </div>
  );
}
