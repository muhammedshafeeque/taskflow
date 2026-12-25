import { useEffect, useState, type FormEvent } from 'react';
import { billingApi, uploadFile, type InvoiceTemplate, type InvoiceTemplateColumn } from '../../lib/api';

const COLUMN_LABELS: Record<InvoiceTemplateColumn, string> = {
  period: 'Service period',
  quantity: 'Quantity',
  unitPrice: 'Rate',
  discount: 'Discount',
  tax: 'Tax rate',
};

const field = 'mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm';

/**
 * How the invoice and credit note PDF looks (AUT-155): logo, legal name and address, tax IDs, bank and payment
 * details, terms, footer, colour and which columns show. Empty fields use the company profile.
 */
export function InvoiceTemplateSettings({ token }: { token: string | null }) {
  const [open, setOpen] = useState(false);
  // The form holds only what the workspace saved; what the PDF uses (with the company profile filled in) is `shown`.
  const [form, setForm] = useState<InvoiceTemplate | null>(null);
  const [shown, setShown] = useState<InvoiceTemplate | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const apply = (d: { template: InvoiceTemplate; saved: Partial<InvoiceTemplate> }) => {
    setShown(d.template);
    setForm({
      title: d.saved.title ?? '',
      creditNoteTitle: d.saved.creditNoteTitle ?? '',
      legalName: d.saved.legalName ?? '',
      address: d.saved.address ?? '',
      taxIds: d.saved.taxIds ?? [],
      logoUrl: d.saved.logoUrl ?? '',
      bankDetails: d.saved.bankDetails ?? '',
      terms: d.saved.terms ?? '',
      footer: d.saved.footer ?? '',
      accentColor: d.saved.accentColor ?? d.template.accentColor,
      columns: d.saved.columns ?? d.template.columns,
    });
  };

  useEffect(() => {
    if (!token) return;
    billingApi.invoiceTemplate(token).then((res) => {
      if (res.success && res.data) apply(res.data);
    });
  }, [token]);

  if (!form || !shown) return null;
  const set = <K extends keyof InvoiceTemplate>(k: K, v: InvoiceTemplate[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));

  async function onLogo(file: File | undefined) {
    if (!file || !token) return;
    if (!/^image\/(png|jpeg)$/.test(file.type)) {
      setMsg('Use a PNG or JPEG logo.');
      return;
    }
    setBusy(true);
    const res = await uploadFile(file, token);
    setBusy(false);
    if (res.success && res.data) set('logoUrl', res.data.url);
    else setMsg(res.message ?? 'Upload failed');
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!token || !form) return;
    setBusy(true);
    setMsg('');
    const res = await billingApi.saveInvoiceTemplate(
      { ...form, taxIds: form.taxIds.filter((t) => t.value.trim()) },
      token
    );
    setBusy(false);
    if (res.success && res.data) {
      apply(res.data);
      setMsg('Saved. Every invoice and credit note PDF uses it from now on.');
    } else setMsg((res as { message?: string }).message ?? 'Could not save');
  }

  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[color:var(--text-muted)]">Invoice PDF: {shown.legalName || 'your company'}, {shown.columns.map((c) => COLUMN_LABELS[c]).join(', ') || 'description and amount'}</p>
        <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setOpen((o) => !o)}>
          {open ? 'Close' : 'Change invoice PDF'}
        </button>
      </div>
      {open && (
        <form onSubmit={save} className="mt-3 grid gap-3 sm:grid-cols-2" aria-label="Invoice PDF">
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Legal name
            <input className={field} value={form.legalName} placeholder={shown.legalName} maxLength={200} onChange={(e) => set('legalName', e.target.value)} />
          </label>
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Logo (PNG or JPEG)
            <input type="file" accept="image/png,image/jpeg" className="mt-1 block text-xs" onChange={(e) => void onLogo(e.target.files?.[0])} />
            {!form.logoUrl && shown.logoUrl && <span className="block mt-1">Using the company logo.</span>}
            {form.logoUrl && (
              <button type="button" className="mt-1 text-[11px] underline" onClick={() => set('logoUrl', '')}>
                Remove logo
              </button>
            )}
          </label>
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Address
            <textarea className={field} rows={3} value={form.address} placeholder={shown.address} maxLength={500} onChange={(e) => set('address', e.target.value)} />
          </label>
          <div className="text-[11px] text-[color:var(--text-muted)] space-y-1">
            Tax IDs
            {[...form.taxIds, { label: '', value: '' }].slice(0, 6).map((t, i) => (
              <div key={i} className="flex gap-1">
                <input
                  aria-label={`Tax ID ${i + 1} name`}
                  placeholder="GSTIN"
                  className={`${field} w-28`}
                  value={t.label}
                  onChange={(e) => {
                    const next = [...form.taxIds];
                    next[i] = { ...(next[i] ?? { value: '' }), label: e.target.value };
                    set('taxIds', next);
                  }}
                />
                <input
                  aria-label={`Tax ID ${i + 1}`}
                  className={field}
                  value={t.value}
                  onChange={(e) => {
                    const next = [...form.taxIds];
                    next[i] = { ...(next[i] ?? { label: '' }), value: e.target.value };
                    set('taxIds', next);
                  }}
                />
              </div>
            ))}
          </div>
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Bank and payment details
            <textarea className={field} rows={3} value={form.bankDetails} maxLength={1000} onChange={(e) => set('bankDetails', e.target.value)} />
          </label>
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Terms
            <textarea className={field} rows={3} value={form.terms} maxLength={2000} onChange={(e) => set('terms', e.target.value)} />
          </label>
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Footer
            <input className={field} value={form.footer} maxLength={300} onChange={(e) => set('footer', e.target.value)} />
          </label>
          <div className="flex gap-3">
            <label className="block text-[11px] text-[color:var(--text-muted)]">
              Title
              <input className={field} value={form.title} placeholder={shown.title} maxLength={40} onChange={(e) => set('title', e.target.value)} />
            </label>
            <label className="block text-[11px] text-[color:var(--text-muted)]">
              Colour
              <input type="color" className="mt-1 block h-8 w-12" value={form.accentColor} onChange={(e) => set('accentColor', e.target.value)} />
            </label>
          </div>
          <fieldset className="sm:col-span-2 text-[11px] text-[color:var(--text-muted)]">
            <legend>Columns</legend>
            <div className="mt-1 flex flex-wrap gap-3">
              {(Object.keys(COLUMN_LABELS) as InvoiceTemplateColumn[]).map((c) => (
                <label key={c} className="flex items-center gap-1 text-sm text-[color:var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={form.columns.includes(c)}
                    onChange={(e) => set('columns', e.target.checked ? [...form.columns, c] : form.columns.filter((x) => x !== c))}
                  />
                  {COLUMN_LABELS[c]}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="sm:col-span-2 flex items-center gap-3">
            <button type="submit" disabled={busy} className="btn-primary px-3 py-1.5 rounded-lg text-sm">
              Save
            </button>
            <span className="text-[11px] text-[color:var(--text-muted)]">Fields left empty use the company profile.</span>
          </div>
        </form>
      )}
      {msg && <p className="mt-2 text-[11px] text-[color:var(--text-muted)]">{msg}</p>}
    </div>
  );
}
