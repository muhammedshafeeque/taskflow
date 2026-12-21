import { useState } from 'react';
import { api } from '../../lib/api';

type Paused = { at: string; reason: string } | null | undefined;

/** Shown on a customer while new work for it is paused (AUT-105), with a way to allow it again or to pause it. */
export function WorkPauseBanner({ accountId, paused, canUpdate, token, onChange }: { accountId: string; paused: Paused; canUpdate: boolean; token: string; onChange: () => void }) {
  const [reason, setReason] = useState('');
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  const send = async (path: 'pause-work' | 'resume-work') => {
    setError('');
    const r = await api.post(`/crm/accounts/${accountId}/${path}`, path === 'pause-work' ? { reason } : {}, token);
    if (!r.success) return setError(r.message ?? 'Could not change it');
    setAsking(false);
    setReason('');
    onChange();
  };
  if (!paused?.at) {
    if (!canUpdate) return null;
    return (
      <div className="mb-4 text-sm">
        {asking ? (
          <div className="flex flex-wrap items-center gap-2">
            <input aria-label="Why new work is paused" className="min-w-[16rem] flex-1 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-1.5" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why, for example an unpaid invoice" />
            <button className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5" onClick={() => send('pause-work')}>Pause new work</button>
            <button className="text-[color:var(--text-muted)]" onClick={() => setAsking(false)}>Cancel</button>
          </div>
        ) : (
          <button className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--accent)]" onClick={() => setAsking(true)}>Pause new work for this customer…</button>
        )}
        {error && <p role="alert" className="mt-1 text-rose-500">{error}</p>}
      </div>
    );
  }
  return (
    <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
      <span>
        <strong>New work is paused</strong> since {new Date(paused.at).toLocaleDateString()}: {paused.reason}. New projects and sprints for this customer are refused; work under way goes on.
      </span>
      {canUpdate && <button className="ml-auto rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5" onClick={() => send('resume-work')}>Allow new work again</button>}
      {error && <p role="alert" className="w-full text-rose-500">{error}</p>}
    </div>
  );
}
