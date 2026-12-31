import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { billingApi, type AgeingBucket, type ReceivablesAgeing } from '../../lib/api';

export const AGEING_LABELS: Record<AgeingBucket, string> = {
  current: 'Not yet due',
  d1_30: '1 to 30 days',
  d31_60: '31 to 60 days',
  d61_90: '61 to 90 days',
  d90_plus: 'Over 90 days',
};

const amount = (n: number) => (n ? n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '');

/** What each customer still owes, by how far past due, in each currency (AUT-156). */
export function ReceivablesAgeingReport({ token }: { token: string | null }) {
  const [asOf, setAsOf] = useState('');
  const [data, setData] = useState<ReceivablesAgeing | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    billingApi.receivablesAgeing(token, { asOf: asOf || undefined }).then((res) => {
      if (res.success && res.data) {
        setData(res.data);
        setError('');
      } else setError((res as { message?: string }).message ?? 'Could not load the report');
    });
  }, [token, asOf]);

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3" aria-label="Receivables ageing">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Receivables ageing</h2>
        <label className="text-[11px] text-[color:var(--text-muted)]">
          As of
          <input type="date" className="ml-2 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </label>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {data && data.rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">Nothing is owed.</p>}
      {data && data.rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left py-2 font-medium">Customer</th>
                <th className="text-left py-2 font-medium">Currency</th>
                {data.buckets.map((b) => (
                  <th key={b} className="text-right py-2 font-medium">
                    {AGEING_LABELS[b]}
                  </th>
                ))}
                <th className="text-right py-2 font-medium">Total</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={`${r.accountId}-${r.currency}`} className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-2">
                    <Link to={`/crm/accounts/${r.accountId}`} className="text-[color:var(--accent)] hover:underline">
                      {r.accountName}
                    </Link>
                  </td>
                  <td className="py-2">{r.currency}</td>
                  {data.buckets.map((b) => (
                    <td key={b} className={`py-2 text-right tabular-nums ${b === 'd90_plus' && r[b] ? 'text-red-600' : ''}`}>
                      {amount(r[b])}
                    </td>
                  ))}
                  <td className="py-2 text-right tabular-nums font-medium">{amount(r.total)}</td>
                </tr>
              ))}
              {data.totals.map((t) => (
                <tr key={`total-${t.currency}`} className="border-t-2 border-[color:var(--border-subtle)] font-semibold">
                  <td className="py-2">Total</td>
                  <td className="py-2">{t.currency}</td>
                  {data.buckets.map((b) => (
                    <td key={b} className="py-2 text-right tabular-nums">
                      {amount(t[b])}
                    </td>
                  ))}
                  <td className="py-2 text-right tabular-nums">{amount(t.total)}</td>
                </tr>
              ))}
              {data.baseTotal && data.totals.length > 1 && (
                <tr className="border-t border-[color:var(--border-subtle)] font-semibold">
                  <td className="py-2">All in {data.baseTotal.currency}</td>
                  <td className="py-2 text-xs font-normal text-[color:var(--text-muted)]">converted</td>
                  {data.buckets.map((b) => (
                    <td key={b} className="py-2 text-right tabular-nums">
                      {amount(data.baseTotal?.[b] ?? 0)}
                    </td>
                  ))}
                  <td className="py-2 text-right tabular-nums">{amount(data.baseTotal.total)}</td>
                </tr>
              )}
            </tbody>
          </table>
          {data.baseTotal && data.totals.length > 1 && (
            <p className="mt-2 text-xs text-[color:var(--text-muted)]">
              {Object.keys(data.baseTotal.rateDates).length
                ? `Converted with the rates of ${Object.entries(data.baseTotal.rateDates).map(([c, d]) => `${c} ${d}`).join(', ')}.`
                : 'Converted with the rates in Core, Currencies.'}
              {data.baseTotal.missing.length ? ` Left out, no rate: ${data.baseTotal.missing.join(', ')}.` : ''}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
