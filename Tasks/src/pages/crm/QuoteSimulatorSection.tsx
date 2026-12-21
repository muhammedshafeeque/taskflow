import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { CurrencyAutocomplete } from '../../components/CurrencyAutocomplete';
import { coreApi, crmApi, type CoreCurrency } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { btnPrimary, errorOf, inputCls } from './crmFormat';

type Form = { target: string; minimum: string; approve: boolean; cost: string; currency: string; days: string };

/** Quote simulator settings (AUT-107): margins, contractor cost, and how long a reserved team is kept. */
export default function QuoteSimulatorSection({ onError }: { onError: (m: string) => void }) {
  const { token } = useAuth();
  const [form, setForm] = useState<Form | null>(null);
  const [currencies, setCurrencies] = useState<CoreCurrency[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useLoad(token ?? null, async (active) => {
    const [res, list] = await Promise.all([crmApi.simulatorSettings(token!), coreApi.listCurrencies(token!)]);
    if (!active()) return;
    if (list.success && list.data) setCurrencies(list.data);
    if (!res.success || !res.data) return onError(errorOf(res, 'Could not load the quote simulator settings.'));
    const s = res.data;
    setForm({
      target: String(s.targetMarginPercent),
      minimum: String(s.minimumMarginPercent),
      approve: s.approveBelowMinimum,
      cost: s.contractorHourlyCost == null ? '' : String(s.contractorHourlyCost),
      currency: s.contractorCurrency,
      days: String(s.reservationDays),
    });
  });
  if (!form) return null;
  const set = (patch: Partial<Form>) => {
    setSaved(false);
    setForm({ ...form, ...patch });
  };

  async function save() {
    if (!token || !form) return;
    setSaving(true);
    const res = await crmApi.saveSimulatorSettings(
      {
        targetMarginPercent: Number(form.target),
        minimumMarginPercent: Number(form.minimum),
        approveBelowMinimum: form.approve,
        contractorHourlyCost: form.cost === '' ? null : Number(form.cost),
        contractorCurrency: form.currency,
        reservationDays: Number(form.days),
      },
      token
    );
    setSaving(false);
    if (!res.success) return onError(errorOf(res, 'Could not save the quote simulator settings.'));
    setSaved(true);
  }

  const field = (label: string, key: 'target' | 'minimum' | 'cost' | 'days', placeholder?: string) => (
    <label className="block text-sm space-y-1">
      <span>{label}</span>
      <input type="number" min={0} value={form[key]} placeholder={placeholder} onChange={(e) => set({ [key]: e.target.value })} className={inputCls} />
    </label>
  );

  return (
    <section className="space-y-3">
      <div>
        <h2 className="font-semibold">Quote simulator</h2>
        <p className="text-xs text-[color:var(--text-muted)]">
          While a quotation is written, the simulator shows who could do the work, when it would be delivered and the margin. Only people who may see hourly cost see amounts; others see whether the margin is on target.
        </p>
      </div>
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {field('Target margin (%)', 'target')}
          {field('Minimum margin (%)', 'minimum')}
          {field('Keep a reserved team for (days)', 'days')}
          {field('Contractor cost per hour', 'cost', 'Not set')}
          <div className="text-sm space-y-1">
            <span>Contractor currency</span>
            <CurrencyAutocomplete value={form.currency} onChange={(code: string) => set({ currency: code })} currencies={currencies} />
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.approve} onChange={(e) => set({ approve: e.target.checked })} />
          Ask for approval before a quotation below the minimum margin is sent or accepted
        </label>
        <p className="text-xs text-[color:var(--text-muted)]">
          It goes through the quotation approval chain when that is on, otherwise to people with the right “Approve quotations below the minimum margin”.
        </p>
        <div className="flex items-center gap-3">
          <button type="button" className={btnPrimary} disabled={saving} onClick={() => void save()}>Save simulator settings</button>
          {saved && <span className="text-xs text-emerald-500">Saved</span>}
        </div>
      </div>
    </section>
  );
}
