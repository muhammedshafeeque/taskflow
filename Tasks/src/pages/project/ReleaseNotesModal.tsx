import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { releaseNotesApi, type ReleaseNoteView } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { isLastEnvironment, noteFor, type NoteAudience } from '../../lib/releaseNotes';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { ReleaseNotesMarkdownBody } from '../../components/ReleaseNotesMarkdown';

const AUDIENCES: Array<{ key: NoteAudience; label: string; hint: string }> = [
  { key: 'customer', label: 'Customers', hint: 'Shown in the customer portal once published. Issue keys, internal items, ticket subjects and reporters are kept out.' },
  { key: 'support', label: 'Support', hint: 'Fixed tickets, known issues and help articles to check.' },
  { key: 'internal', label: 'Internal', hint: 'Every issue, open risks and migrations. Becomes the version’s release notes for the environment.' },
];

/**
 * Release notes of a version for customers, support and the team (AUT-118). Drafted on release, or here before it;
 * the person edits and publishes.
 */
export function ReleaseNotesModal({
  projectId,
  version,
  environments,
  canWrite,
  onClose,
}: {
  projectId: string;
  version: { id: string; name: string; releasedAtByEnvironment?: Record<string, string> };
  environments: Array<{ id: string; name: string; order: number }>;
  canWrite: boolean;
  onClose: () => void;
}) {
  const { token } = useAuth();
  const [rows, setRows] = useState<ReleaseNoteView[]>([]);
  // The last environment the version reached, or "before release".
  const reached = environments.filter((e) => version.releasedAtByEnvironment?.[e.id]).sort((a, b) => b.order - a.order)[0]?.id ?? null;
  const [envId, setEnvId] = useState<string | null>(reached);
  const [tab, setTab] = useState<NoteAudience>('customer');
  const [edits, setEdits] = useState<Partial<Record<NoteAudience, string>>>({});
  const [preview, setPreview] = useState(false);
  const [labels, setLabels] = useState('');
  const [notify, setNotify] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const { reload } = useLoad(token ? `${projectId}:${version.id}` : null, async (active) => {
    const r = await releaseNotesApi.list(projectId, version.id, token!);
    if (active() && r.success) setRows(r.data ?? []);
  });
  const note = noteFor(rows, envId);
  const text = (k: NoteAudience) => edits[k] ?? note?.[k] ?? '';
  const published = note?.status === 'published';
  const tellReporters = notify ?? isLastEnvironment(environments, envId);
  const switchEnv = (id: string) => {
    setEnvId(id || null);
    setEdits({});
    setNotify(null);
    setMessage('');
  };

  const draft = async () => {
    if (!token) return;
    setBusy(true);
    const r = await releaseNotesApi.draft(projectId, { versionId: version.id, environmentId: envId, ...(labels.trim() ? { internalLabels: labels } : {}) }, token);
    setBusy(false);
    if (!r.success) return setMessage(r.message ?? 'Could not draft the notes');
    setEdits({});
    setMessage(
      [r.data?.aiNote ? `Drafted from the records only: ${r.data.aiNote}` : r.data?.usedAi ? 'Drafted. AI worded the notes: check them before publishing.' : 'Drafted from the records.', r.data?.removedFromCustomer ? `${r.data.removedFromCustomer} line(s) naming something internal were left out of the customer notes.` : '']
        .filter(Boolean)
        .join(' ')
    );
    reload();
  };
  const save = async () => {
    if (!token || !note) return;
    setBusy(true);
    const r = await releaseNotesApi.update(projectId, note.id, edits, token);
    setBusy(false);
    if (!r.success) return setMessage(r.message ?? 'Could not save');
    setEdits({});
    setMessage('Saved.');
    reload();
  };
  const publish = async () => {
    if (!token || !note) return;
    if (!confirm(`Publish the notes for ${version.name}${note.environmentName ? ` → ${note.environmentName}` : ''}? Customers will see them in the portal${tellReporters ? ', and the reporters of fixed tickets get an email' : ''}.`)) return;
    setBusy(true);
    const r = await releaseNotesApi.publish(projectId, note.id, { ...edits, notifyReporters: tellReporters }, token);
    setBusy(false);
    if (!r.success) return setMessage(r.message ?? 'Could not publish');
    setEdits({});
    setMessage(`Published.${r.data?.notified ? ` ${r.data.notified} reporter(s) told.` : ''}`);
    reload();
  };

  const audience = AUDIENCES.find((a) => a.key === tab)!;
  const dirty = Object.keys(edits).length > 0;
  return (
    <Modal
      wide
      title={`Release notes · ${version.name}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Close</GhostButton>
          {canWrite && !published && (
            <GhostButton disabled={busy} onClick={draft}>
              {note ? 'Draft again' : 'Draft notes'}
            </GhostButton>
          )}
          {canWrite && note && dirty && (
            <GhostButton disabled={busy} onClick={save}>
              Save
            </GhostButton>
          )}
          {canWrite && note && !published && (
            <PrimaryButton disabled={busy} onClick={publish}>
              Publish
            </PrimaryButton>
          )}
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Environment">
          <Select value={envId ?? ''} onChange={(e) => switchEnv(e.target.value)}>
            <option value="">Before release</option>
            {[...environments]
              .sort((a, b) => a.order - b.order)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                  {version.releasedAtByEnvironment?.[e.id] ? ' (released)' : ''}
                </option>
              ))}
          </Select>
        </Field>
        {canWrite && !published && (
          <Field label="Labels that keep an issue out of customer notes">
            <TextInput placeholder={note?.internalLabels.join(', ') || 'internal'} value={labels} onChange={(e) => setLabels(e.target.value)} />
          </Field>
        )}
      </div>
      {message && <p className="rounded-md bg-[color:var(--bg-page)] px-3 py-2 text-xs">{message}</p>}
      {!note ? (
        <p className="text-sm text-[color:var(--text-muted)]">
          No notes for this environment yet. {canWrite ? 'Draft them from the issues, tickets and requirements in the version.' : ''}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[color:var(--text-muted)]">
            <StatusPill label={note.status} tone={published ? 'green' : 'amber'} />
            <span>
              {note.counts.issues} issues · {note.counts.tickets} tickets · {note.counts.requirements} requirements · {note.counts.internal} kept internal
            </span>
            {note.usedAi && <span>✨ Worded by AI</span>}
            {published && note.notifiedAt && <span>{note.notified} reporter(s) told</span>}
          </div>
          <div className="flex gap-1 border-b border-[color:var(--border-subtle)]" role="tablist">
            {AUDIENCES.filter((a) => a.key !== 'support' || note.support !== null).map((a) => (
              <button
                key={a.key}
                role="tab"
                aria-selected={tab === a.key}
                onClick={() => setTab(a.key)}
                className={`px-3 py-1.5 text-sm ${tab === a.key ? 'border-b-2 border-[color:var(--accent)] font-medium' : 'text-[color:var(--text-muted)]'}`}
              >
                {a.label}
                {edits[a.key] !== undefined ? ' •' : ''}
              </button>
            ))}
            <label className="ml-auto flex items-center gap-1 text-xs">
              <input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} /> Preview
            </label>
          </div>
          <p className="text-[11px] text-[color:var(--text-muted)]">{audience.hint}</p>
          {preview || !canWrite ? (
            <ReleaseNotesMarkdownBody notes={text(tab)} projectId={projectId} className="max-h-[50vh] overflow-auto" />
          ) : (
            <TextArea rows={16} className="font-mono text-xs" value={text(tab)} onChange={(e) => setEdits({ ...edits, [tab]: e.target.value })} />
          )}
          {canWrite && !published && (
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={tellReporters} onChange={(e) => setNotify(e.target.checked)} />
              Email the reporters of fixed tickets when publishing
            </label>
          )}
        </>
      )}
    </Modal>
  );
}
