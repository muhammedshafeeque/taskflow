import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { crmApi, postForFileUrl, type QuoteTemplate } from '../../lib/api';
import { btnPrimary, btnSecondary, errorOf, inputCls } from './crmFormat';

/**
 * The quotation PDF (AUT-251): colour, wording and sections, on the same layout and company details as invoices.
 * Numbers and dates follow the customer's format when set, else the workspace's.
 */
export default function QuoteTemplateSection({ onError, canManage }: { onError: (m: string) => void; canManage: boolean }) {
  const { token } = useAuth();
  const [form, setForm] = useState<QuoteTemplate | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!token) return;
    void crmApi.quoteTemplate(token).then((res) => {
      if (!res.success || !res.data) return onError(errorOf(res, 'Could not load the quotation template.'));
      setForm(res.data.template);
    });
  }, [token, onError]);

  // A live preview, redrawn a moment after each change.
  useEffect(() => {
    if (!token || !form || !canManage) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      const r = await postForFileUrl('/crm/settings/quote-template/preview', form, token);
      if (r.success && r.url) {
        setPreview((old) => {
          if (old) URL.revokeObjectURL(old);
          return r.url!;
        });
        setPreviewError('');
      } else setPreviewError(r.message ?? 'Could not draw the preview');
    }, 600);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [form, token, canManage]);

  if (!form) return null;
  const set = (patch: Partial<QuoteTemplate>) => {
    setSaved(false);
    setForm((f) => (f ? { ...f, ...patch } : f));
  };

  async function save() {
    if (!token || !form) return;
    setSaving(true);
    const res = await crmApi.saveQuoteTemplate(form, token);
    setSaving(false);
    if (!res.success || !res.data) return onError(errorOf(res, 'Could not save the quotation template.'));
    setForm(res.data.template);
    setSaved(true);
  }

  const text = (key: keyof QuoteTemplate, label: string, placeholder?: string, multiline = false) => (
    <label className="block space-y-1 text-sm">
      <span className="text-xs text-[color:var(--text-muted)]">{label}</span>
      {multiline ? (
        <textarea rows={3} className={inputCls} value={String(form[key] ?? '')} placeholder={placeholder} onChange={(e) => set({ [key]: e.target.value } as Partial<QuoteTemplate>)} disabled={!canManage} />
      ) : (
        <input className={inputCls} value={String(form[key] ?? '')} placeholder={placeholder} onChange={(e) => set({ [key]: e.target.value } as Partial<QuoteTemplate>)} disabled={!canManage} />
      )}
    </label>
  );
  const flag = (key: 'showSummary' | 'showHours' | 'showAcceptance', label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={form[key]} onChange={(e) => set({ [key]: e.target.checked } as Partial<QuoteTemplate>)} disabled={!canManage} />
      {label}
    </label>
  );

  return (
    <section className="space-y-3" aria-label="Quotation PDF">
      <div>
        <h2 className="font-semibold">Quotation PDF</h2>
        <p className="text-xs text-[color:var(--text-muted)]">
          Colour, wording and sections of the quotation PDF. Company name, address, tax IDs and logo come from the invoice template in Billing. Numbers and dates follow the customer’s format when it has one, otherwise the workspace’s. A quotation already sent keeps the look it was sent with.
        </p>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            {text('title', 'Title')}
            <label className="block space-y-1 text-sm">
              <span className="text-xs text-[color:var(--text-muted)]">Accent colour</span>
              <span className="flex items-center gap-2">
                <input type="color" value={form.accentColor} onChange={(e) => set({ accentColor: e.target.value })} disabled={!canManage} aria-label="Accent colour" />
                <input className={inputCls} value={form.accentColor} onChange={(e) => set({ accentColor: e.target.value })} disabled={!canManage} aria-label="Accent colour code" />
              </span>
            </label>
          </div>
          {flag('showSummary', 'Show the summary box (line count, validity, currency)')}
          {flag('showHours', 'Show estimated hours')}
          {flag('showAcceptance', 'Show acceptance and signature lines')}
          {text('validityText', 'When the quotation has an end date ({date} is replaced)', 'This quotation is valid until {date}.')}
          {text('noEndDateText', 'When it has no end date (empty says nothing)')}
          {form.showAcceptance && (
            <>
              {text('acceptanceText', 'Acceptance wording', undefined, true)}
              <div className="grid gap-3 sm:grid-cols-2">
                {text('signatoryCaption', 'Under your signature')}
                {text('customerCaption', 'Under the customer’s signature')}
              </div>
            </>
          )}
          {text('terms', 'Terms', 'Printed on every quotation', true)}
          {text('footer', 'Footer', 'Empty: company name and website')}
          {canManage && (
            <div className="flex items-center gap-2">
              <button type="button" className={btnPrimary} disabled={saving} onClick={() => void save()}>
                {saving ? 'Saving…' : 'Save'}
              </button>
              {saved && <span className="text-xs text-[color:var(--text-muted)]">Saved. New and draft quotations use it.</span>}
              {preview && (
                <a className={btnSecondary} href={preview} target="_blank" rel="noopener noreferrer">
                  Open preview
                </a>
              )}
            </div>
          )}
        </div>
        {canManage && (
          <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-2 min-h-[420px]">
            {preview ? (
              <iframe title="Quotation preview" src={preview} className="h-[560px] w-full rounded-xl" />
            ) : (
              <p className="p-4 text-sm text-[color:var(--text-muted)]">{previewError || 'Drawing the preview…'}</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
