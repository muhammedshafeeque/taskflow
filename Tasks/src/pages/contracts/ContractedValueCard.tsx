import { useState } from 'react';
import { Link } from 'react-router-dom';
import SectionCard from '../../components/SectionCard';
import { contractsApi, type ContractedValueReport } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

/**
 * Contracted value per customer over time (AUT-297): for each month, the value of the contracts in force at
 * its end, per customer and per currency, built from contract creation, edits and approved amendments.
 */

function monthLabel(m: string): string {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

function amount(v: number): string {
  return v === 0 ? '·' : v.toLocaleString(undefined, { maximumFractionDigits: 0 });
}

function monthsAgo(n: number): string {
  const d = new Date();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function ContractedValueCard({ token }: { token: string }) {
  const [from, setFrom] = useState(() => monthsAgo(11));
  const [to, setTo] = useState(() => monthsAgo(0));
  const [report, setReport] = useState<ContractedValueReport | null>(null);
  const [error, setError] = useState('');

  useLoad(`${token}|${from}|${to}`, async (active) => {
    const r = await contractsApi.contractedValue(token, { from, to });
    if (!active()) return;
    if (r.success && r.data) {
      setReport(r.data);
      setError('');
    } else setError(r.message ?? 'Could not load the report');
  });

  return (
    <SectionCard
      title="Contracted value by customer"
      description="Value of the contracts in force at the end of each month, per currency, with edits and approved amendments applied when they happened."
      actions={
        <div className="flex items-center gap-1 text-xs">
          <input type="month" aria-label="From month" className="rounded-md border border-[color:var(--border-subtle)] bg-transparent px-2 py-1" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
          <span>to</span>
          <input type="month" aria-label="To month" className="rounded-md border border-[color:var(--border-subtle)] bg-transparent px-2 py-1" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} />
        </div>
      }
    >
      {error ? (
        <p className="text-sm text-red-400" role="alert">{error}</p>
      ) : !report ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : report.rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)] py-6 text-center">No contracts in force in these months.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums" aria-label="Contracted value by customer and month">
            <thead>
              <tr className="text-left text-[color:var(--text-muted)]">
                <th className="py-1 pr-3 font-normal">Customer</th>
                <th className="py-1 pr-3 font-normal">Currency</th>
                {report.months.map((m) => (
                  <th key={m} className="py-1 pr-3 text-right font-normal whitespace-nowrap">{monthLabel(m)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.rows.map((r) => (
                <tr key={`${r.customer.type}-${r.customer.id}-${r.currency}`} className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-1 pr-3 whitespace-nowrap">
                    {r.customer.type === 'account' && r.customer.id ? <Link to={`/crm/accounts/${r.customer.id}`} className="hover:underline">{r.customer.name}</Link> : r.customer.name}
                  </td>
                  <td className="py-1 pr-3">{r.currency}</td>
                  {r.values.map((v, i) => (
                    <td key={report.months[i]} className="py-1 pr-3 text-right">{amount(v)}</td>
                  ))}
                </tr>
              ))}
              {report.totals.map((t) => (
                <tr key={`total-${t.currency}`} className="border-t border-[color:var(--border-subtle)] font-semibold">
                  <td className="py-1 pr-3">Total</td>
                  <td className="py-1 pr-3">{t.currency}</td>
                  {t.values.map((v, i) => (
                    <td key={report.months[i]} className="py-1 pr-3 text-right">{amount(v)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SectionCard>
  );
}
