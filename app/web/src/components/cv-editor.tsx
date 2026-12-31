"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Card, PageHeader, Scope, StatusPill } from "@/components/scope-ui";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/control";
import { cn } from "@/lib/cn";
import { saveWithToast } from "@/lib/toast";
import { useAutosave } from "@/lib/use-autosave";
import { activateResume, activeResume, changeResume, createResume, fetchResume, isMatching, type Resume, type ResumeSummary, type ResumesView } from "@/lib/resumes";

type Draft = { name: string; content: string };
const NEW_RESUME: Draft = { name: "", content: "" };
/** `key` identifies the open form: it stays the same when a new resume gets its id, so typing is not interrupted. */
type OpenForm = { key: number; id: number | null };

/** `view` comes from the page, which the root AutoRefresh re-renders, so the matching progress stays current. */
export function CvEditor({ view, error }: { view: ResumesView | null; error: string | null }) {
  const router = useRouter();
  const [form, setForm] = useState<OpenForm | null>(() => (view ? { key: 0, id: activeResume(view)?.id ?? null } : null));
  const [busy, setBusy] = useState(false);
  const selected = view?.resumes.find((resume) => resume.id === form?.id) ?? null;

  // The first view may arrive after a failed load. The active resume opens first.
  useEffect(() => {
    if (view && !form) setForm({ key: 0, id: activeResume(view)?.id ?? null });
  }, [view, form]);

  const open = (id: number | null) => setForm((current) => (current?.id === id && id !== null ? current : { key: (current?.key ?? 0) + 1, id }));

  async function run(action: () => Promise<Resume>) {
    setBusy(true);
    await saveWithToast("Resume", async () => ({ ok: true, value: await action() }));
    router.refresh();
    setBusy(false);
  }

  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader
        title="Resumes"
        subtitle="Keep one resume per kind of job. The active one decides the match percentage of every posting."
        actions={selected && !selected.active && (
          <>
            {!selected.archived && <Button variant="outline" disabled={busy} onClick={() => void run(() => activateResume(selected.id))}>Make active</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => void run(() => changeResume(selected.id, { archived: !selected.archived }))}>
              {selected.archived ? "Restore" : "Archive"}
            </Button>
          </>
        )}
      />

      {error && <p role="alert" className="mt-4 text-sm text-dash-error">Resumes could not be loaded: {error}</p>}
      {view?.progress && isMatching(view) && (
        <p role="status" className="mt-4 text-sm tabular-nums text-muted">Matching postings with the active resume: {view.progress.done} of {view.progress.total}</p>
      )}

      {view && form && (
        <div className="mt-6 grid gap-4 lg:grid-cols-[16rem_1fr_1fr]">
          <Card className="self-start p-3">
            <ul className="space-y-1">
              {view.resumes.map((resume) => (
                <li key={resume.id}><ResumeOption resume={resume} selected={resume.id === form.id} onSelect={() => open(resume.id)} /></li>
              ))}
            </ul>
            <Button variant="outline" className="mt-3 w-full" onClick={() => open(null)}>Add resume</Button>
          </Card>
          <ResumeForm
            key={form.key}
            initialId={form.id}
            onStored={(id) => {
              setForm((current) => (current?.key === form.key ? { ...current, id } : current));
              router.refresh();
            }}
          />
        </div>
      )}
    </Scope>
  );
}

/** Name, content and preview of one resume. Each change saves itself; a new resume is created once it has a name and content. */
function ResumeForm({ initialId, onStored }: { initialId: number | null; onStored: (id: number) => void }) {
  const [draft, setDraft] = useState<Draft | null>(initialId === null ? NEW_RESUME : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const storedId = useRef(initialId);
  // Saves run one after the other, so the second save of a new resume already knows its id.
  const autosave = useAutosave<Draft>("Resume", async (next) => {
    const resume = await (storedId.current === null ? createResume(next.name, next.content) : changeResume(storedId.current, next));
    storedId.current = resume.id;
    onStored(resume.id);
    return { ok: true, value: next };
  });

  useEffect(() => {
    if (initialId === null) return;
    let current = true;
    void fetchResume(initialId).then((result) => {
      if (!current) return;
      if (result.state === "ok") setDraft({ name: result.data.name, content: result.data.content });
      else setLoadError(result.reason);
    });
    return () => { current = false; };
  }, [initialId]);

  function change(patch: Partial<Draft>) {
    if (!draft) return;
    const next = { ...draft, ...patch };
    setDraft(next);
    if (next.name.trim() && next.content.trim()) autosave.edit(next);
    else autosave.hold();
  }

  if (loadError) return <p role="alert" className="text-sm text-dash-error lg:col-span-2">This resume could not be opened: {loadError}</p>;
  return (
    <>
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted">
          Name
          <Input value={draft?.name ?? ""} disabled={!draft} maxLength={80} placeholder="Backend, Research…" onChange={(e) => change({ name: e.target.value })} className="px-3 py-2 text-sm" />
        </label>
        <label className="flex flex-1 flex-col gap-1 text-xs text-muted">
          Content (Markdown)
          <Textarea value={draft?.content ?? ""} disabled={!draft} spellCheck={false} onChange={(e) => change({ content: e.target.value })} className="min-h-[60vh] flex-1 resize-none p-4 font-mono text-sm leading-relaxed" />
        </label>
      </div>
      <Card className="report-prose min-h-[60vh] overflow-auto">
        {draft?.content.trim() ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{draft.content}</ReactMarkdown> : <p className="text-muted">The preview appears here.</p>}
      </Card>
    </>
  );
}

function ResumeOption({ resume, selected, onSelect }: { resume: ResumeSummary; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected}
      className={cn("flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors max-sm:min-h-[44px]", selected ? "bg-surface-hover text-foreground" : "text-muted hover:bg-surface-hover hover:text-foreground")}
    >
      <span className="min-w-0">
        <span className="block truncate font-medium">{resume.name}</span>
        <span className="text-xs text-faint">Version {resume.version}</span>
      </span>
      {resume.active && <StatusPill status="ok" label="Active" />}
      {resume.archived && <StatusPill status="no_data" label="Archived" />}
    </button>
  );
}
