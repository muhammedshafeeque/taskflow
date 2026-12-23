import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { issuesApi, projectsApi, type CloneIssueOptions, type MoveIssuePreview, type Project } from '../../lib/api';

const panel =
  'w-full max-w-lg bg-[color:var(--bg-elevated)] border border-[color:var(--border-subtle)] rounded-2xl p-6 shadow-xl animate-scale-in max-h-[90vh] overflow-y-auto';
const input =
  'w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40';
const btn = 'px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs hover:bg-[color:var(--bg-page)] disabled:opacity-50';

function Backdrop({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-fade-in p-4" onClick={onClose}>
      {children}
    </div>,
    document.body
  );
}

const CLONE_PARTS: Array<[keyof CloneIssueOptions, string]> = [
  ['subtasks', 'Subtasks'],
  ['checklist', 'Checklist'],
  ['labels', 'Labels'],
  ['links', 'Links to other issues'],
  ['attachments', 'Attachments'],
  ['watchers', 'Watchers'],
];

/** Copy an issue in its project (AUT-125). */
export function CloneIssueDialog({
  issue,
  token,
  onClose,
  onCloned,
}: {
  issue: { _id: string; title: string };
  token: string;
  onClose: () => void;
  onCloned: (key: string) => void;
}) {
  const [title, setTitle] = useState(`${issue.title} (copy)`);
  const [parts, setParts] = useState<CloneIssueOptions>({ subtasks: true, checklist: true, labels: true, links: false, attachments: true, watchers: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const res = await issuesApi.clone(issue._id, { ...parts, title: title.trim() || undefined }, token);
    setBusy(false);
    if (res.success && res.data) onCloned(res.data.key);
    else setError(res.message ?? 'Could not clone the issue');
  }

  return (
    <Backdrop onClose={onClose}>
      <form role="dialog" aria-label="Clone issue" className={panel} onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2 className="text-sm font-semibold text-[color:var(--text-primary)] mb-3">Clone issue</h2>
        {error && <p className="text-xs text-red-400 mb-2" role="alert">{error}</p>}
        <label htmlFor="clone-title" className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Title</label>
        <input id="clone-title" className={input} value={title} maxLength={500} onChange={(e) => setTitle(e.target.value)} />
        <p className="mt-3 mb-1 text-xs font-medium text-[color:var(--text-primary)]">Also copy</p>
        <div className="grid grid-cols-2 gap-1.5">
          {CLONE_PARTS.map(([k, label]) => (
            <label key={k} className="inline-flex items-center gap-2 text-xs text-[color:var(--text-primary)]">
              <input type="checkbox" checked={Boolean(parts[k])} onChange={(e) => setParts((p) => ({ ...p, [k]: e.target.checked }))} />
              {label}
            </label>
          ))}
        </div>
        <p className="mt-3 text-[11px] text-[color:var(--text-muted)]">
          The copy starts in the project&apos;s first status, is linked to this issue, and only joins its sprint if that sprint isn&apos;t completed.
        </p>
        <div className="flex justify-end gap-2 pt-4">
          <button type="button" className={`${btn} text-[color:var(--text-muted)]`} onClick={onClose}>Cancel</button>
          <button type="submit" className={`${btn} text-[color:var(--text-primary)]`} disabled={busy}>{busy ? 'Cloning…' : 'Clone'}</button>
        </div>
      </form>
    </Backdrop>
  );
}

type Row = { from: string; to: string | null };

function MapRows({ title, rows, options, value, onChange }: { title: string; rows: Row[]; options: string[]; value: Record<string, string>; onChange: (from: string, to: string) => void }) {
  if (!rows.length) return null;
  return (
    <div className="mt-3">
      <p className="text-xs font-medium text-[color:var(--text-primary)] mb-1">{title}</p>
      <div className="space-y-1">
        {rows.map((r) => (
          <div key={r.from} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-xs">
            <span className="text-[color:var(--text-muted)] truncate">{r.from}</span>
            <span aria-hidden className="text-[color:var(--text-muted)]">→</span>
            <select
              aria-label={`${title} for ${r.from}`}
              className={input}
              value={value[r.from] ?? ''}
              onChange={(e) => onChange(r.from, e.target.value)}
            >
              <option value="">Choose…</option>
              {options.map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Move an issue and its subtasks to another project, mapping values to that project's (AUT-125). */
export function MoveIssueDialog({
  issue,
  currentProjectId,
  token,
  onClose,
  onMoved,
}: {
  issue: { _id: string; title: string };
  currentProjectId: string;
  token: string;
  onClose: () => void;
  onMoved: (projectId: string, key: string) => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [target, setTarget] = useState('');
  const [preview, setPreview] = useState<MoveIssuePreview | null>(null);
  const [statusMap, setStatusMap] = useState<Record<string, string>>({});
  const [typeMap, setTypeMap] = useState<Record<string, string>>({});
  const [priorityMap, setPriorityMap] = useState<Record<string, string>>({});
  const [fieldMap, setFieldMap] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    projectsApi.list(1, 100, token).then((res) => {
      if (res.success && res.data) setProjects(res.data.data.filter((p) => p._id !== currentProjectId));
    });
  }, [token, currentProjectId]);

  useEffect(() => {
    if (!target) return;
    let active = true;
    issuesApi.movePreview(issue._id, target, token).then((res) => {
      if (!active) return;
      if (res.success && res.data) {
        const p = res.data;
        const pick = (rows: Row[]) => Object.fromEntries(rows.filter((r) => r.to).map((r) => [r.from, r.to as string]));
        setPreview(p);
        setStatusMap(pick(p.statuses));
        setTypeMap(pick(p.types));
        setPriorityMap(pick(p.priorities));
        setFieldMap(Object.fromEntries(p.customFields.filter((f) => f.to).map((f) => [f.id, f.to as string])));
      } else {
        setPreview(null);
        setError(res.message ?? 'Could not load the target project');
      }
    });
    return () => {
      active = false;
    };
  }, [target, issue._id, token]);

  const missing = preview
    ? [...preview.statuses.filter((r) => !statusMap[r.from]), ...preview.types.filter((r) => !typeMap[r.from]), ...preview.priorities.filter((r) => !priorityMap[r.from])].length
    : 0;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) return;
    setBusy(true);
    setError('');
    const res = await issuesApi.move(issue._id, { project: target, statusMap, typeMap, priorityMap, customFieldMap: fieldMap }, token);
    setBusy(false);
    if (res.success && res.data) onMoved(res.data.project._id, res.data.key);
    else setError(res.message ?? 'Could not move the issue');
  }

  return (
    <Backdrop onClose={onClose}>
      <form role="dialog" aria-label="Move issue" className={panel} onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2 className="text-sm font-semibold text-[color:var(--text-primary)] mb-3">Move to another project</h2>
        {error && <p className="text-xs text-red-400 mb-2" role="alert">{error}</p>}
        <label htmlFor="move-target" className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Project</label>
        <select
          id="move-target"
          className={input}
          value={target}
          onChange={(e) => {
            setPreview(null);
            setError('');
            setTarget(e.target.value);
          }}
        >
          <option value="">Choose a project…</option>
          {projects.map((p) => (
            <option key={p._id} value={p._id}>{p.key} · {p.name}</option>
          ))}
        </select>
        {preview && (
          <>
            <p className="mt-3 text-xs text-[color:var(--text-muted)]">
              {preview.issueCount === 1 ? 'This issue' : `This issue and its ${preview.issueCount - 1} subtask${preview.issueCount === 2 ? '' : 's'}`} get new
              {' '}{preview.target.key} keys. The old key keeps working. Comments, time, attachments and history stay; sprint, milestone and versions are cleared.
            </p>
            <MapRows title="Status" rows={preview.statuses} options={preview.target.statuses} value={statusMap} onChange={(f, t) => setStatusMap((m) => ({ ...m, [f]: t }))} />
            <MapRows title="Type" rows={preview.types} options={preview.target.types} value={typeMap} onChange={(f, t) => setTypeMap((m) => ({ ...m, [f]: t }))} />
            <MapRows title="Priority" rows={preview.priorities} options={preview.target.priorities} value={priorityMap} onChange={(f, t) => setPriorityMap((m) => ({ ...m, [f]: t }))} />
            {preview.customFields.length > 0 && (
              <div className="mt-3">
                <p className="text-xs font-medium text-[color:var(--text-primary)] mb-1">Custom fields</p>
                {preview.customFields.map((f) => (
                  <div key={f.id} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-xs mb-1">
                    <span className="text-[color:var(--text-muted)] truncate">{f.label}</span>
                    <span aria-hidden className="text-[color:var(--text-muted)]">→</span>
                    <select aria-label={`Custom field for ${f.label}`} className={input} value={fieldMap[f.id] ?? ''} onChange={(e) => setFieldMap((m) => ({ ...m, [f.id]: e.target.value }))}>
                      <option value="">Drop this value</option>
                      {preview.target.customFields.map((t) => (
                        <option key={t.id} value={t.id}>{t.label}</option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        <div className="flex justify-end gap-2 pt-4">
          <button type="button" className={`${btn} text-[color:var(--text-muted)]`} onClick={onClose}>Cancel</button>
          <button type="submit" className={`${btn} text-[color:var(--text-primary)]`} disabled={busy || !preview || missing > 0}>
            {busy ? 'Moving…' : 'Move'}
          </button>
        </div>
      </form>
    </Backdrop>
  );
}
