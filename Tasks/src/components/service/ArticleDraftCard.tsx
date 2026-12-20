import { useState } from 'react';
import { Link } from 'react-router-dom';
import { autopilotApi, type ArticleDraft } from '../../lib/api';
import { Field, GhostButton, PrimaryButton, TextArea, TextInput } from '../moduleKit';

/** A help article AI wrote from a resolved ticket (AUT-112). Customers see it only after someone publishes it. */
export function ArticleDraftCard({ draft, token, showTicket = false, onDone }: { draft: ArticleDraft; token: string; showTicket?: boolean; onDone: () => void }) {
  const [text, setText] = useState({ title: draft.title, category: draft.category, problem: draft.problem, cause: draft.cause, steps: draft.steps.join('\n') });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch: Partial<typeof text>) => setText((t) => ({ ...t, ...patch }));
  const run = async (work: () => Promise<{ success: boolean; message?: string }>) => {
    setBusy(true);
    setError('');
    const r = await work();
    setBusy(false);
    if (r.success) onDone();
    else setError(r.message ?? 'That did not work. Try again.');
  };
  const steps = text.steps.split('\n').map((s) => s.trim()).filter(Boolean);
  return (
    <section aria-label="Suggested help article" className="space-y-3 rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-4">
      <div>
        <p className="text-sm font-semibold">Suggested help article</p>
        <p className="text-xs text-[color:var(--text-muted)]">
          Written by AI{showTicket && draft.ticket ? <> from <Link to={`/service/tickets?ticket=${draft.ticketId}`} className="text-[color:var(--accent)] hover:underline">{draft.ticket}</Link></> : ' from this ticket'}. All customers can read it once published, so check that it is right and names nobody.
        </p>
      </div>
      {draft.similar && <p className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-2 text-xs">There is already an article like this: “{draft.similar}”.</p>}
      <Field label="Title"><TextInput value={text.title} maxLength={150} onChange={(e) => set({ title: e.target.value })} /></Field>
      <Field label="Category"><TextInput value={text.category} maxLength={60} onChange={(e) => set({ category: e.target.value })} /></Field>
      <Field label="Problem"><TextArea rows={3} value={text.problem} onChange={(e) => set({ problem: e.target.value })} /></Field>
      <Field label="Cause (optional)"><TextArea rows={2} value={text.cause} onChange={(e) => set({ cause: e.target.value })} /></Field>
      <Field label="What to do, one step per line"><TextArea rows={4} value={text.steps} onChange={(e) => set({ steps: e.target.value })} /></Field>
      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex gap-2">
        <PrimaryButton type="button" disabled={busy || !text.title.trim() || !text.problem.trim() || !steps.length} onClick={() => void run(() => autopilotApi.publishDraft(draft.id, { ...text, steps }, token))}>Publish</PrimaryButton>
        <GhostButton type="button" disabled={busy} onClick={() => void run(() => autopilotApi.dismissDraft(draft.id, token))}>Dismiss</GhostButton>
      </div>
    </section>
  );
}
