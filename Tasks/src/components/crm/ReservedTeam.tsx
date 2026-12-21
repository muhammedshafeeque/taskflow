import { useState } from 'react';
import { crmApi, type QuoteReservation } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { day } from './simulatorFormat';

/** The people booked from this quotation: tentative until the deal is won (AUT-107). Shows nothing when there are none. */
export function ReservedTeam({ token, quoteId, canRelease }: { token: string; quoteId: string; canRelease: boolean }) {
  const [rows, setRows] = useState<QuoteReservation[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLoad(`${token}|${quoteId}`, async (active) => {
    const res = await crmApi.quoteTeam(quoteId, token);
    if (active() && res.success && res.data) setRows(res.data);
  });
  if (!rows.length) return null;
  const tentative = rows.filter((r) => !r.firm);

  async function release() {
    setBusy(true);
    setError('');
    const res = await crmApi.releaseQuoteTeam(quoteId, token);
    setBusy(false);
    if (res.success && res.data) setRows(res.data);
    else setError((res as { message?: string }).message ?? 'Could not release the team.');
  }

  return (
    <section aria-label="Reserved team" className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{tentative.length ? 'Reserved team' : 'Booked team'}</h2>
        {canRelease && tentative.length > 0 && (
          <button type="button" disabled={busy} onClick={() => void release()} className="text-[12px] text-[color:var(--accent)] hover:underline disabled:opacity-50">
            {busy ? 'Releasing…' : 'Release'}
          </button>
        )}
      </div>
      <ul className="space-y-2 text-sm">
        {rows.map((r) => (
          <li key={r._id} className="flex justify-between gap-3">
            <span className="truncate">{r.name}</span>
            <span className="text-[color:var(--text-muted)] tabular-nums whitespace-nowrap">
              {r.percent}%, {day(r.startDate)} to {day(r.endDate)}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-[12px] text-[color:var(--text-muted)]">{tentative.length ? `Tentative, kept until ${day(tentative[0].expiresAt, true)}.` : 'Firm.'}</p>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </section>
  );
}
