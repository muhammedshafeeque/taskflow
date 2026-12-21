import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api, financeCaptureApi, uploadFile, type CaptureField, type ReceiptRead } from '../../lib/api';
import { FORM_KEY, lowRing } from '../../lib/captureFields';
import { AiWhy } from '../../components/ai/AiSuggestion';
import { CaptureConfidence } from '../../components/ai/CaptureConfidence';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, Select, TextArea, TextInput } from '../../components/moduleKit';
import type { Row } from '../../components/CrudPage';

/**
 * The leave and expense forms of Me. The tabs open them empty; the HR assistant (AUT-116) opens them filled in, and
 * the person checks and sends them. Either way the request goes through the same self-service endpoint.
 */
export function LeaveRequestModal({ initial, onClose, onSent }: { initial: Row; onClose: () => void; onSent: () => void }) {
  const { token } = useAuth();
  const [form, setForm] = useState<Row>(initial);
  const [types, setTypes] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  useLoad(token ?? null, async (active) => {
    const r = await api.get<Row[]>('/me/hr/leave/types', token!);
    if (!active() || !r.success) return;
    setTypes(r.data ?? []);
    if (!form.leaveTypeId && r.data?.[0]) setForm((f) => ({ ...f, leaveTypeId: r.data![0]._id }));
  });
  const apply = async () => {
    if (!token) return;
    setBusy(true);
    const r = await api.post('/me/hr/leave', form, token);
    setBusy(false);
    if (!r.success) return alert(r.message);
    onSent();
  };
  return (
    <Modal
      title="Apply for leave"
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton disabled={busy} onClick={apply}>
            Submit
          </PrimaryButton>
        </>
      }
    >
      <Field label="Leave type">
        <Select value={String(form.leaveTypeId ?? '')} onChange={(e) => setForm({ ...form, leaveTypeId: e.target.value })}>
          {types.map((t) => (
            <option key={String(t._id)} value={String(t._id)}>
              {String(t.name)}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From">
          <TextInput type="date" value={String(form.startDate ?? '')} onChange={(e) => setForm({ ...form, startDate: e.target.value, endDate: form.endDate || e.target.value })} />
        </Field>
        <Field label="To">
          <TextInput type="date" value={String(form.endDate ?? '')} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={Boolean(form.halfDay)} onChange={(e) => setForm({ ...form, halfDay: e.target.checked })} /> Half day
      </label>
      <Field label="Reason">
        <TextArea rows={3} value={String(form.reason ?? '')} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
      </Field>
    </Modal>
  );
}

export function ExpenseClaimModal({ initial, onClose, onSent }: { initial: Row; onClose: () => void; onSent: () => void }) {
  const { token } = useAuth();
  const [form, setForm] = useState<Row>(initial);
  const [categories, setCategories] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A receipt read by AI (AUT-117): every field it filled shows how sure it was until the person changes it. */
  const [read, setRead] = useState<ReceiptRead | null>(null);
  const [reading, setReading] = useState(false);
  const [changed, setChanged] = useState<Set<string>>(new Set());
  const set = (key: string, value: unknown) => {
    setForm((f) => ({ ...f, [key]: value }));
    setChanged((c) => new Set(c).add(key));
  };
  const readField = (key: keyof ReceiptRead['fields']): CaptureField<unknown> | undefined => (read && !changed.has(FORM_KEY[key]) ? read.fields[key] : undefined);
  const readReceipt = async (file: File | undefined) => {
    if (!token || !file) return;
    setReading(true);
    const r = await financeCaptureApi.readReceipt(file, token);
    setReading(false);
    if (!r.success || !r.data) return alert(r.message ?? 'The receipt could not be read');
    const d = r.data;
    const v = d.fields;
    setRead(d);
    setChanged(new Set());
    setForm((f) => ({
      ...f,
      captureId: d.captureId,
      description: v.description.value ?? (v.merchant.value ? `${v.merchant.value}` : f.description),
      amount: v.amount.value ?? f.amount,
      currency: v.currency.value ?? f.currency,
      expenseDate: v.date.value ?? f.expenseDate,
      category: v.category.value ?? f.category,
      projectId: v.projectId.value ?? f.projectId,
      notes: [v.merchant.value ? `Merchant: ${v.merchant.value}` : '', v.tax.value !== null ? `Tax on receipt: ${v.tax.value}` : ''].filter(Boolean).join('\n') || f.notes,
      receiptUrls: [...((f.receiptUrls as string[]) ?? []), d.file.url],
    }));
  };
  useLoad(token ?? null, async (active) => {
    const r = await api.get<string[]>('/me/hr/expense-categories', token!);
    if (!active() || !r.success) return;
    const list = (r.data ?? []).filter(Boolean);
    setCategories(list);
    if (!form.category && list[0]) setForm((f) => ({ ...f, category: list[0] }));
  });
  const submit = async () => {
    if (!token) return;
    setBusy(true);
    const r = await api.post('/me/hr/expenses', form, token);
    setBusy(false);
    if (!r.success) return alert(r.message);
    onSent();
  };
  const upload = async (files: FileList | null) => {
    if (!token || !files?.length) return;
    setUploading(true);
    const urls: string[] = [...((form.receiptUrls as string[]) ?? [])];
    for (const f of Array.from(files)) {
      const r = await uploadFile(f, token);
      if (r.success && r.data) urls.push(r.data.url);
    }
    setUploading(false);
    setForm((f) => ({ ...f, receiptUrls: urls }));
  };
  return (
    <Modal
      title="New expense claim"
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton disabled={uploading || busy} onClick={submit}>
            Submit
          </PrimaryButton>
        </>
      }
    >
      <div className="mb-3 rounded-lg border border-dashed border-[color:var(--border)] p-3">
        <label className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">✨ Read a receipt</span>
          <span className="text-[11px] text-[color:var(--text-muted)]">Photo or PDF. AI fills in the claim; you check it and submit.</span>
          <input type="file" accept="image/jpeg,image/png,image/webp,image/gif,application/pdf" disabled={reading} onChange={(e) => readReceipt(e.target.files?.[0])} className="text-xs" />
        </label>
        {reading ? <p className="mt-2 text-xs text-[color:var(--text-muted)]">Reading the receipt…</p> : null}
        {read ? <div className="mt-2"><AiWhy ai={read.ai} label="✨ Filled in from the receipt by AI. Fields marked amber need a look." /></div> : null}
        {read?.duplicates.length ? (
          <div className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
            <p className="font-medium">This may already be claimed:</p>
            <ul className="mt-1 list-disc pl-4">
              {read.duplicates.map((x, i) => (
                <li key={i}>
                  {x.why}
                  {x.reference ? `: ${x.reference}, ${x.description}, ${x.amount} ${x.currency ?? ''} on ${x.expenseDate} (${x.status})` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <Field label="Description">
        <TextInput className={lowRing(readField('description')?.low)} value={String(form.description ?? '')} onChange={(e) => set('description', e.target.value)} />
        <CaptureConfidence field={readField('description')} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Category">
          {categories.length ? (
            <Select value={String(form.category ?? '')} onChange={(e) => set('category', e.target.value)}>
              {[...new Set([...(form.category && !categories.includes(String(form.category)) ? [String(form.category)] : []), ...categories])].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
          ) : (
            <TextInput value={String(form.category ?? '')} onChange={(e) => set('category', e.target.value)} />
          )}
          <CaptureConfidence field={readField('category')} />
        </Field>
        <Field label="Date">
          <TextInput className={lowRing(readField('date')?.low)} type="date" value={String(form.expenseDate ?? '')} onChange={(e) => set('expenseDate', e.target.value)} />
          <CaptureConfidence field={readField('date')} />
        </Field>
        <Field label="Amount">
          <TextInput className={lowRing(readField('amount')?.low)} type="number" step="any" value={String(form.amount ?? '')} onChange={(e) => set('amount', e.target.value)} />
          <CaptureConfidence field={readField('amount')} />
        </Field>
        <Field label="Currency (blank = company default)">
          <TextInput className={lowRing(readField('currency')?.low)} value={String(form.currency ?? '')} maxLength={3} onChange={(e) => set('currency', e.target.value.toUpperCase())} />
          <CaptureConfidence field={readField('currency')} />
        </Field>
      </div>
      {read?.projects.length ? (
        <Field label="Project (optional)">
          <Select value={String(form.projectId ?? '')} onChange={(e) => set('projectId', e.target.value || undefined)}>
            <option value="">No project</option>
            {read.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <CaptureConfidence field={readField('projectId')} />
        </Field>
      ) : null}
      <Field label="Receipts">
        <input type="file" multiple accept="image/*,application/pdf" onChange={(e) => upload(e.target.files)} />
        <span className="block text-[11px] text-[color:var(--text-muted)] mt-1">{uploading ? 'Uploading…' : `${((form.receiptUrls as string[]) ?? []).length} attached`}</span>
      </Field>
    </Modal>
  );
}
