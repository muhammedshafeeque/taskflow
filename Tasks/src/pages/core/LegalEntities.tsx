import { useEffect, useState } from 'react';
import { withTaxIdSaveAnyway } from '../../lib/saveAnyway';
import { coreApi, type LegalEntity, type LegalEntityBank } from '../../lib/api';

const TAX_TYPES = ['GSTIN', 'PAN', 'TAN', 'VAT', 'EIN', 'ABN', 'TRN', 'CIN', 'OTHER'];
const field = 'h-8 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 text-[13px]';

type Draft = Omit<LegalEntity, '_id' | 'isDefault'> & { _id?: string; isDefault?: boolean };
const blank = (): Draft => ({ name: '', legalName: '', address: {}, taxRegistrations: [], bankAccounts: [], defaultCurrencyCode: '' });

/** AUT-195: the companies and branches that issue invoices, payslips, purchase orders and contracts. */
export default function LegalEntities({ token, canEdit }: { token: string; canEdit: boolean }) {
  const [rows, setRows] = useState<LegalEntity[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => coreApi.listEntities(token).then((r) => r.success && r.data && setRows(r.data));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError('');
    const { _id, taxWarnings: _w, ...body } = draft as typeof draft & { taxWarnings?: unknown };
    const r = await withTaxIdSaveAnyway((confirmed) => {
      const b = { ...body, ...(confirmed ? { taxIdConfirmed: true } : {}) } as typeof body;
      return _id ? coreApi.updateEntity(_id, b, token) : coreApi.createEntity(b, token);
    });
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setDraft(null);
    void load();
  }

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const setAddr = (k: string, v: string) => setDraft((d) => (d ? { ...d, address: { ...d.address, [k]: v } } : d));
  const setBank = (i: number, patch: Partial<LegalEntityBank>) => setDraft((d) => (d ? { ...d, bankAccounts: d.bankAccounts.map((b, j) => (j === i ? { ...b, ...patch } : b)) } : d));

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Legal entities and branches</h2>
          <p className="text-[12px] text-[color:var(--text-muted)]">Each one has its own legal name, address, tax registrations and bank accounts. New documents use the project's entity, then the customer's, then the default.</p>
        </div>
        {canEdit && !draft && <button type="button" className="btn-primary h-8 px-3 rounded-lg text-[13px]" onClick={() => setDraft(blank())}>Add entity</button>}
      </div>
      <ul className="divide-y divide-[color:var(--border-subtle)]">
        {rows.map((e) => (
          <li key={e._id} className="py-2 flex items-center justify-between gap-2 text-[13px]">
            <div className="min-w-0">
              <span className="font-medium">{e.name}</span>
              {e.isDefault && <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200">Default</span>}
              <div className="text-[12px] text-[color:var(--text-muted)] truncate">
                {[e.legalName, e.address?.city, e.address?.country].filter(Boolean).join(' · ')}
                {e.taxRegistrations.length > 0 && ` · ${e.taxRegistrations.map((t) => `${t.type} ${t.number}`).join(', ')}`}
                {e.bankAccounts.length > 0 && ` · ${e.bankAccounts.map((b) => `${b.bankName ?? 'Bank'} ${b.accountNumberMasked ?? ''}`).join(', ')}`}
              </div>
              {(e.taxWarnings ?? []).map((w) => (
                <div key={w.number} className="text-[12px] text-amber-600">
                  {w.number}: {w.problem}
                </div>
              ))}
            </div>
            {canEdit && <button type="button" className="text-[12px] text-[color:var(--accent)]" onClick={() => setDraft({ ...e, bankAccounts: e.bankAccounts.map((b) => ({ ...b, accountNumber: '' })) })}>Edit</button>}
          </li>
        ))}
      </ul>
      {draft && (
        <div className="rounded-lg border border-[color:var(--border-subtle)] p-3 space-y-3 text-[12px]">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <label>Name<input className={field} value={draft.name} onChange={(e) => set({ name: e.target.value })} /></label>
            <label>Legal name<input className={field} value={draft.legalName ?? ''} onChange={(e) => set({ legalName: e.target.value })} /></label>
            <label>Default currency<input className={field} maxLength={3} value={draft.defaultCurrencyCode ?? ''} onChange={(e) => set({ defaultCurrencyCode: e.target.value.toUpperCase() })} /></label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {(['line1', 'line2', 'city', 'state', 'stateCode', 'postalCode', 'country'] as const).map((k) => (
              <label key={k}>{{ line1: 'Address line 1', line2: 'Address line 2', city: 'City', state: 'State', stateCode: 'State code (GST)', postalCode: 'Postal code', country: 'Country' }[k]}
                <input className={field} value={draft.address?.[k] ?? ''} onChange={(e) => setAddr(k, e.target.value)} />
              </label>
            ))}
          </div>
          <div className="space-y-1">
            <div className="font-medium">Tax registrations</div>
            {draft.taxRegistrations.map((t, i) => (
              <div key={i} className="flex gap-2">
                <select className={`${field} max-w-[8rem]`} value={t.type} onChange={(e) => set({ taxRegistrations: draft.taxRegistrations.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)) })}>
                  {TAX_TYPES.map((x) => <option key={x}>{x}</option>)}
                </select>
                <input className={field} value={t.number} onChange={(e) => set({ taxRegistrations: draft.taxRegistrations.map((x, j) => (j === i ? { ...x, number: e.target.value } : x)) })} />
                <button type="button" onClick={() => set({ taxRegistrations: draft.taxRegistrations.filter((_, j) => j !== i) })}>Remove</button>
              </div>
            ))}
            <button type="button" className="text-[color:var(--accent)]" onClick={() => set({ taxRegistrations: [...draft.taxRegistrations, { type: 'GSTIN', number: '' }] })}>Add tax registration</button>
          </div>
          <div className="space-y-1">
            <div className="font-medium">Bank accounts</div>
            {draft.bankAccounts.map((b, i) => (
              <div key={i} className="grid grid-cols-2 sm:grid-cols-6 gap-2">
                <input className={field} placeholder="Bank" value={b.bankName ?? ''} onChange={(e) => setBank(i, { bankName: e.target.value })} />
                <input className={field} placeholder="Account name" value={b.accountName ?? ''} onChange={(e) => setBank(i, { accountName: e.target.value })} />
                <input className={field} placeholder={b.accountNumberMasked ? `Saved ${b.accountNumberMasked}` : 'Account number'} value={b.accountNumber ?? ''} onChange={(e) => setBank(i, { accountNumber: e.target.value })} />
                <input className={field} placeholder="IFSC" value={b.ifsc ?? ''} onChange={(e) => setBank(i, { ifsc: e.target.value })} />
                <input className={field} placeholder="SWIFT" value={b.swift ?? ''} onChange={(e) => setBank(i, { swift: e.target.value })} />
                <input className={field} placeholder="IBAN" value={b.iban ?? ''} onChange={(e) => setBank(i, { iban: e.target.value })} />
              </div>
            ))}
            <button type="button" className="text-[color:var(--accent)]" onClick={() => set({ bankAccounts: [...draft.bankAccounts, {}] })}>Add bank account</button>
          </div>
          <label className="flex items-center gap-2"><input type="checkbox" checked={Boolean(draft.isDefault)} onChange={(e) => set({ isDefault: e.target.checked })} /> Default entity for new documents</label>
          {error && <p className="text-rose-500">{error}</p>}
          <div className="flex gap-2">
            <button type="button" className="btn-primary h-8 px-3 rounded-lg" disabled={busy} onClick={() => void save()}>Save</button>
            <button type="button" className="h-8 px-3 rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setDraft(null)}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}
