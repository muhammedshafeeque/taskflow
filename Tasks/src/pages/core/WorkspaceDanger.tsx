import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { organizationsApi, type WorkspaceExportRow } from '../../lib/api';

type OrgDetail = { _id?: string; name?: string; createdBy?: string; deletionScheduledFor?: string };

/** Owner only (AUT-345): export everything, and delete the workspace after a 30-day grace period. */
export default function WorkspaceDanger() {
  const { user, token } = useAuth();
  const orgId = user?.activeOrganizationId;
  const [org, setOrg] = useState<OrgDetail | null>(null);
  const [exports, setExports] = useState<WorkspaceExportRow[]>([]);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    if (!token || !orgId) return;
    let live = true;
    void organizationsApi.get(orgId, token).then(async (r) => {
      const o = (r.data as { organization?: OrgDetail } | undefined)?.organization ?? null;
      if (!live) return;
      setOrg(o);
      if (o && String(o.createdBy) === user?.id) {
        const e = await organizationsApi.listExports(orgId, token);
        if (live && e.success && Array.isArray(e.data)) setExports(e.data);
      }
    });
    return () => { live = false; };
  }, [token, orgId, user?.id, version]);

  if (!org || String(org.createdBy) !== user?.id || !token || !orgId) return null;
  const say = (ok: boolean, text: string) => setMessage({ ok, text });

  const exportNow = async () => {
    setBusy(true);
    const r = await organizationsApi.requestExport(orgId, token);
    setBusy(false);
    if (!r.success) return say(false, (r as { message?: string }).message ?? 'Could not start the export');
    say(true, "The export is being made. You'll get a notification when it's ready.");
    void load();
  };
  const remove = async () => {
    setBusy(true);
    const r = await organizationsApi.requestDelete(orgId, { confirmName: name, code }, token);
    setBusy(false);
    if (!r.success) return say(false, (r as { message?: string }).message ?? 'Could not delete');
    setName('');
    setCode('');
    say(true, 'The workspace is archived and will be deleted in 30 days. You can cancel until then.');
    void load();
  };
  const cancel = async () => {
    setBusy(true);
    const r = await organizationsApi.cancelDelete(orgId, token);
    setBusy(false);
    if (!r.success) return say(false, (r as { message?: string }).message ?? 'Could not cancel');
    say(true, 'The delete is cancelled and the workspace is open again.');
    void load();
  };

  return (
    <section aria-labelledby="ws-danger-h" className="rounded-lg border border-[color:var(--border-subtle)] p-4 space-y-3">
      <h2 id="ws-danger-h" className="text-sm font-semibold text-[color:var(--text-primary)]">Export or delete this workspace</h2>
      <div>
        <button type="button" disabled={busy} onClick={() => void exportNow()} className="rounded-md border border-[color:var(--border-subtle)] px-3 py-1 text-xs disabled:opacity-60">Export all data</button>
        {exports.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs">
            {exports.map((e) => (
              <li key={e._id} className="flex items-center gap-2">
                <span>{new Date(e.createdAt).toLocaleString()}</span>
                <span className="text-[color:var(--text-muted)]">{e.status === 'ready' ? `${e.records ?? 0} records` : e.status === 'failed' ? 'Failed' : 'Being made…'}</span>
                {e.status === 'ready' && <button type="button" onClick={() => void organizationsApi.downloadExport(orgId, e._id, token)} className="text-[color:var(--accent)] hover:underline">Download</button>}
              </li>
            ))}
          </ul>
        )}
      </div>
      {org.deletionScheduledFor ? (
        <div className="text-xs">
          <p>This workspace will be deleted on {new Date(org.deletionScheduledFor).toLocaleDateString()}.</p>
          <button type="button" disabled={busy} onClick={() => void cancel()} className="mt-1 rounded-md bg-[color:var(--accent)] px-3 py-1 text-white disabled:opacity-60">Cancel the delete</button>
        </div>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void remove(); }} className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`Type ${org.name} to confirm`} aria-label="Workspace name to confirm" className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1" />
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Two-factor code" aria-label="Two-factor code" inputMode="numeric" autoComplete="one-time-code" className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1" />
          <button type="submit" disabled={busy || name !== org.name || !code.trim()} className="rounded-md bg-[color:var(--text-danger,#dc2626)] px-3 py-1 text-white disabled:opacity-60">Delete workspace</button>
          <p className="sm:col-span-3 text-[color:var(--text-muted)]">It is archived for 30 days first, and you can cancel in that time. Then every record and file in it is removed. People keep their accounts.</p>
        </form>
      )}
      {message && <p role={message.ok ? 'status' : 'alert'} className="text-xs text-[color:var(--text-muted)]">{message.text}</p>}
    </section>
  );
}
