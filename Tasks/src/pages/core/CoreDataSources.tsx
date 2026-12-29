import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { coreApi, type ReferenceDataSource } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

/**
 * Data sources (AUT-256): where each shipped list came from, its version and licence, and the credit some licences
 * ask to be shown. Anyone signed in can open it.
 */
export default function CoreDataSources() {
  const { token } = useAuth();
  const [rows, setRows] = useState<ReferenceDataSource[]>([]);
  const { loading } = useLoad(token ?? null, async (active) => {
    if (!token) return;
    const r = await coreApi.referenceCredits(token);
    if (active() && r.success && Array.isArray(r.data)) setRows(r.data);
  });
  return (
    <div className="p-4 sm:p-6 w-full max-w-4xl space-y-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-[color:var(--text-primary)]">Data sources</h1>
        <p className="text-[12px] text-[color:var(--text-muted)] mt-0.5">The public data sets behind the standard lists, with their licences and credits.</p>
      </div>
      {loading && rows.length === 0 && <p className="text-[12px] text-[color:var(--text-muted)]">Loading…</p>}
      <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] divide-y divide-[color:var(--border-subtle)]">
        {rows.map((r) => (
          <div key={r.id} className="p-4 space-y-1 text-[13px]">
            <p className="font-medium text-[color:var(--text-primary)]">{r.name}</p>
            <p className="text-[12px] text-[color:var(--text-muted)]">
              Source:{' '}
              <a href={r.source.url} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                {r.source.name}
              </a>
              , version {r.source.version}{r.takenOn ? `, taken on ${r.takenOn}` : ''}. Licence:{' '}
              {r.source.licenceUrl ? (
                <a href={r.source.licenceUrl} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                  {r.source.licence}
                </a>
              ) : (
                r.source.licence
              )}
              .
            </p>
            <p className="text-[12px]">{r.credit}</p>
            {r.notes && <p className="text-[11px] text-[color:var(--text-muted)]">{r.notes}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}
