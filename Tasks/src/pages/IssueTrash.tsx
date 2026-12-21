import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { issueTrashApi, projectsApi } from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { trashContents, type TrashEntry } from '../lib/issueTrash';
import { useProjectPermissions } from '../hooks/useProjectPermissions';
import { GhostButton, SectionPage, TextInput } from '../components/moduleKit';
import ConfirmModal from '../components/ConfirmModal';
import { fmtDate } from '../components/crudFormat';

/** Project trash (AUT-121): deleted issues with everything on them, to restore or delete for good. */
export default function IssueTrash() {
  const { projectId } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const { can } = useProjectPermissions(projectId);
  const [rows, setRows] = useState<TrashEntry[] | null>(null);
  const [days, setDays] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [purging, setPurging] = useState<TrashEntry | null>(null);
  const { reload } = useLoad(token && projectId ? `${projectId}` : null, async (active) => {
    const [list, project] = await Promise.all([issueTrashApi.list(projectId!, token!), projectsApi.get(projectId!, token!)]);
    if (!active()) return;
    if (!list.success) setError(list.message ?? 'Could not load the trash');
    setRows(list.data ?? []);
    setDays((project.data as { issueTrashDays?: number } | undefined)?.issueTrashDays ?? 30);
  });
  const restore = async (t: TrashEntry) => {
    const r = await issueTrashApi.restore(projectId!, t.id, token!);
    if (!r.success) return setError(r.message ?? 'Could not restore');
    setNotice(`${t.key} is back, with everything that was on it.`);
    reload();
  };
  const purge = async () => {
    if (!purging) return;
    const r = await issueTrashApi.purge(projectId!, purging.id, token!);
    setPurging(null);
    if (!r.success) return setError(r.message ?? 'Could not delete');
    reload();
  };
  const saveDays = async (n: number) => {
    if (!Number.isInteger(n) || n < 1 || n > 365) return setError('Keep deleted issues for 1 to 365 days');
    const r = await projectsApi.update(projectId!, { issueTrashDays: n }, token!);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setError('');
    setNotice(`Deleted issues are now kept for ${n} days (from the next delete).`);
  };
  return (
    <SectionPage title="Trash" subtitle="Deleted issues, with their subtasks, comments, time and attachments. Restore them, or delete them for good.">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-[color:var(--text-muted)]">Kept for</span>
        {can('setting.project_setting.update') && days !== null ? (
          <TextInput type="number" min={1} max={365} className="w-20" value={String(days)} onChange={(e) => setDays(Number(e.target.value))} onBlur={() => saveDays(days)} />
        ) : (
          <b>{days ?? '…'}</b>
        )}
        <span className="text-[color:var(--text-muted)]">days, then deleted for good.</span>
      </div>
      {error && <p className="text-sm text-red-500">{error}</p>}
      {notice && <p className="text-sm text-emerald-600">{notice}</p>}
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
              <th className="px-4 py-2.5">Issue</th>
              <th className="px-4 py-2.5">With it</th>
              <th className="px-4 py-2.5">Deleted</th>
              <th className="px-4 py-2.5">Gone for good</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).map((t) => (
              <tr key={t.id} className="border-b border-[color:var(--border-subtle)] last:border-0">
                <td className="px-4 py-2.5">
                  <b>{t.key}</b> {t.title}
                </td>
                <td className="px-4 py-2.5 text-xs text-[color:var(--text-muted)]">
                  {trashContents(t)}
                  {t.detached ? ` · ${t.detached} subtask${t.detached === 1 ? '' : 's'} kept and detached` : ''}
                </td>
                <td className="px-4 py-2.5 text-xs">
                  {fmtDate(t.deletedAt)} by {t.deletedBy || 'someone'}
                </td>
                <td className="px-4 py-2.5 text-xs">{fmtDate(t.purgeAt)}</td>
                <td className="px-4 py-2.5 text-right whitespace-nowrap">
                  <GhostButton onClick={() => restore(t)}>Restore</GhostButton>{' '}
                  <button type="button" className="text-xs text-red-500 hover:underline" onClick={() => setPurging(t)}>
                    Delete for good
                  </button>
                </td>
              </tr>
            ))}
            {rows?.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-center text-[color:var(--text-muted)]">
                  The trash is empty.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <ConfirmModal
        open={purging !== null}
        title="Delete for good"
        message={purging ? `${purging.key} and everything with it (${trashContents(purging)}) will be gone for good. This cannot be undone.` : ''}
        confirmLabel="Delete for good"
        onConfirm={purge}
        onCancel={() => setPurging(null)}
      />
    </SectionPage>
  );
}
