import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { GhostButton, Select, StatusPill, TextInput } from '../../components/moduleKit';

type Tax = { txval: number; iamt: number; camt: number; samt: number; csamt: number };
type Problem = { kind: string; document: 'invoice' | 'credit_note' | 'bill' | 'company'; id?: string; number?: string; message: string };
type GstData = {
  period: string;
  fp: string;
  gstin: string | null;
  company: { id: string; name: string } | null;
  companies: Array<{ id: string; name: string; gstin: string | null }>;
  counts: { b2b: number; b2cl: number; b2cs: number; exp: number; creditNotes: number; bills: number };
  totals: { outward: Tax; zeroRated: { txval: number; iamt: number; csamt: number }; nil: number; creditNotes: Tax; outputTax: number; itc: Tax };
  problems: Problem[];
  unconverted: Array<{ kind: string; id: string; number: string; currency: string }>;
  ledgerCheck: { outputTax: number; inputTax: number; gstrOutputTax: number; difference: number } | null;
  gstr1: Record<string, unknown>;
  gstr3b: Record<string, unknown>;
};

const inr = (n: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2 }).format(n || 0);
const lastMonth = () => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return d.toISOString().slice(0, 7);
};
const linkOf = (p: Problem) =>
  p.document === 'invoice' && p.id ? `/billing/invoices/${p.id}` : p.document === 'credit_note' ? '/accounts/credit-notes' : p.document === 'bill' ? '/accounts/bills' : p.document === 'company' ? '/core/company' : null;

function download(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * GSTR-1 and GSTR-3B for one month (AUT-448): the figures, what needs fixing before filing, a check against the
 * ledger's tax, and the JSON files for the GST portal's offline tool.
 */
export default function GstReturnsReport() {
  const { token } = useAuth();
  const [period, setPeriod] = useState(lastMonth);
  const [companyId, setCompanyId] = useState('');
  const [data, setData] = useState<GstData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!token || !/^\d{4}-\d{2}$/.test(period)) return;
    let stale = false;
    const q = new URLSearchParams({ period });
    if (companyId) q.set('legalEntityId', companyId);
    Promise.resolve().then(() => !stale && setLoading(true));
    api.get<GstData>(`/accounts/books/reports/gst-returns?${q}`, token).then((r) => {
      if (stale) return;
      setLoading(false);
      if (r.success && r.data) {
        setData(r.data);
        setError('');
      } else setError(r.message ?? 'Could not work out the GST returns');
    });
    return () => {
      stale = true;
    };
  }, [token, period, companyId]);

  const t = data?.totals;
  const blocking = (data?.problems ?? []).filter((p) => p.kind === 'no_seller_gstin' || p.kind === 'no_hsn' || p.kind === 'no_place_of_supply');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-[color:var(--text-muted)]">
          Month
          <TextInput type="month" value={period} onChange={(e) => setPeriod(e.target.value)} className="block w-40" aria-label="Return month" />
        </label>
        {(data?.companies.length ?? 0) > 1 && (
          <label className="text-xs text-[color:var(--text-muted)]">
            Company
            <Select value={companyId || data?.company?.id || ''} onChange={(e) => setCompanyId(e.target.value)} className="block" aria-label="Company">
              {data!.companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.gstin ? ` · ${c.gstin}` : ' · no GSTIN'}
                </option>
              ))}
            </Select>
          </label>
        )}
        {data && (
          <div className="flex gap-2">
            <GhostButton type="button" disabled={!data.gstin} onClick={() => download(`GSTR1_${data.gstin}_${data.fp}.json`, data.gstr1)}>
              Download GSTR-1 JSON
            </GhostButton>
            <GhostButton type="button" disabled={!data.gstin} onClick={() => download(`GSTR3B_${data.gstin}_${data.fp}.json`, data.gstr3b)}>
              Download GSTR-3B JSON
            </GhostButton>
          </div>
        )}
      </div>
      <p className="text-[12px] text-[color:var(--text-muted)]">
        Open the GSTR-1 file in the GST portal&apos;s Returns Offline Tool, check it there, and upload the file the tool makes. GSTR-3B figures are for typing into the portal, or for its GSTR-3B offline utility. Fix the items below first.
      </p>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {loading && !data && <p className="text-sm text-[color:var(--text-muted)]">Working out the returns…</p>}
      {data && t && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">{data.company?.name ?? 'Company'}</span>
            <span className="font-mono text-xs">{data.gstin ?? 'no GSTIN'}</span>
            {blocking.length ? <StatusPill label={`${blocking.length} to fix before filing`} tone="red" /> : data.problems.length ? <StatusPill label={`${data.problems.length} to check`} tone="amber" /> : <StatusPill label="Ready to check in the offline tool" tone="green" />}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2" aria-label="GSTR-1">
              <h3 className="text-sm font-semibold">GSTR-1</h3>
              <ul className="text-sm space-y-0.5">
                <li>B2B invoices (registered buyers): {data.counts.b2b}</li>
                <li>B2C large invoices (other state, over ₹1 lakh): {data.counts.b2cl}</li>
                <li>B2C small invoices, added up by state and rate: {data.counts.b2cs}</li>
                <li>Exports: {data.counts.exp}</li>
                <li>Credit notes: {data.counts.creditNotes}</li>
              </ul>
              <table className="w-full text-sm">
                <tbody>
                  <tr><td className="py-0.5">Taxable value</td><td className="text-right tabular-nums">{inr(t.outward.txval)}</td></tr>
                  <tr><td className="py-0.5">IGST</td><td className="text-right tabular-nums">{inr(t.outward.iamt)}</td></tr>
                  <tr><td className="py-0.5">CGST</td><td className="text-right tabular-nums">{inr(t.outward.camt)}</td></tr>
                  <tr><td className="py-0.5">SGST / UTGST</td><td className="text-right tabular-nums">{inr(t.outward.samt)}</td></tr>
                  <tr><td className="py-0.5">Cess</td><td className="text-right tabular-nums">{inr(t.outward.csamt)}</td></tr>
                  <tr><td className="py-0.5">Exports and other zero-rated</td><td className="text-right tabular-nums">{inr(t.zeroRated.txval)}</td></tr>
                  <tr><td className="py-0.5">Nil rated</td><td className="text-right tabular-nums">{inr(t.nil)}</td></tr>
                </tbody>
              </table>
              <p className="text-[12px] text-[color:var(--text-muted)]">After credit notes of {inr(t.creditNotes.txval)} taxable value.</p>
            </section>
            <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2" aria-label="GSTR-3B">
              <h3 className="text-sm font-semibold">GSTR-3B</h3>
              <table className="w-full text-sm">
                <thead className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
                  <tr><th className="py-1"></th><th className="text-right">IGST</th><th className="text-right">CGST</th><th className="text-right">SGST</th><th className="text-right">Cess</th></tr>
                </thead>
                <tbody>
                  <tr className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1">3.1 (a) Outward taxable</td>
                    <td className="text-right tabular-nums">{inr(t.outward.iamt)}</td>
                    <td className="text-right tabular-nums">{inr(t.outward.camt)}</td>
                    <td className="text-right tabular-nums">{inr(t.outward.samt)}</td>
                    <td className="text-right tabular-nums">{inr(t.outward.csamt)}</td>
                  </tr>
                  <tr className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1">4 (A)(5) Input tax credit</td>
                    <td className="text-right tabular-nums">{inr(t.itc.iamt)}</td>
                    <td className="text-right tabular-nums">{inr(t.itc.camt)}</td>
                    <td className="text-right tabular-nums">{inr(t.itc.samt)}</td>
                    <td className="text-right tabular-nums">{inr(t.itc.csamt)}</td>
                  </tr>
                </tbody>
              </table>
              <p className="text-[12px] text-[color:var(--text-muted)]">
                Input tax credit counts approved and paid bills from suppliers with a GSTIN. Check it against GSTR-2B before you claim it.
              </p>
              {data.ledgerCheck ? (
                <p className={`text-[12px] ${Math.abs(data.ledgerCheck.difference) < 1 ? 'text-emerald-500' : 'text-amber-400'}`}>
                  {Math.abs(data.ledgerCheck.difference) < 1
                    ? `Output tax agrees with the ledger's tax summary (${inr(data.ledgerCheck.outputTax)}).`
                    : `Output tax here is ${inr(data.ledgerCheck.gstrOutputTax)}, the ledger's tax summary has ${inr(data.ledgerCheck.outputTax)}: ${inr(data.ledgerCheck.difference)} apart.`}
                </p>
              ) : (
                <p className="text-[12px] text-[color:var(--text-muted)]">The ledger check is shown when the books are kept in rupees for one company.</p>
              )}
            </section>
          </div>

          {(data.problems.length > 0 || data.unconverted.length > 0) && (
            <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2" aria-label="Before you file">
              <h3 className="text-sm font-semibold">Before you file</h3>
              <ul className="text-sm space-y-1">
                {data.problems.map((p, i) => {
                  const to = linkOf(p);
                  return (
                    <li key={`${p.kind}-${p.id ?? ''}-${i}`}>
                      {p.number && (to ? <Link to={to} className="font-mono text-xs text-[color:var(--accent)] hover:underline">{p.number}</Link> : <span className="font-mono text-xs">{p.number}</span>)}{' '}
                      {p.message}
                    </li>
                  );
                })}
                {data.unconverted.map((u) => (
                  <li key={`fx-${u.id}`}>
                    <span className="font-mono text-xs">{u.number}</span> is in {u.currency} with no rate to rupees on its date, so it is left out. Add the rate in Exchange rates.
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
