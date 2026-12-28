import { useState, type FormEvent } from 'react';
import { Field, PrimaryButton, SectionPage, TextInput } from '../../components/moduleKit';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { APP_NAME } from '../../brand';

type Settings = {
  enabled: boolean;
  monthlyLimitUsd: number;
  inputPrice: number | null;
  outputPrice: number | null;
  provider: string | null;
  model: string | null;
  price: { input: number; output: number } | null;
  spentUsd: number;
  usage: Array<{ name: string; questions: number; costUsd: number }>;
};
const usd = (n: number) => `$${n.toFixed(2)}`;
const text = (n: number | null) => (n === null ? '' : String(n));

/** Core → Ask Atrium (AUT-104): on or off for the workspace, the monthly limit, and what it has cost. */
export function CoreAsk() {
  const { token } = useAuth();
  const [data, setData] = useState<Settings | null>(null);
  const [form, setForm] = useState({ enabled: false, monthlyLimitUsd: '', inputPrice: '', outputPrice: '' });
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const show = (s: Settings) => {
    setData(s);
    setForm({ enabled: s.enabled, monthlyLimitUsd: String(s.monthlyLimitUsd), inputPrice: text(s.inputPrice), outputPrice: text(s.outputPrice) });
  };
  useLoad(token ? 'core-ask' : null, async (active) => {
    const r = await api.get<Settings>('/ai/ask/settings', token!);
    if (!active()) return;
    if (r.success && r.data) show(r.data);
    else setError(r.message ?? 'Could not load the settings');
  });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setSaved(false);
    const r = await api.patch<Settings>('/ai/ask/settings', form, token!);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    show(r.data);
    setSaved(true);
  };
  const number = (key: 'monthlyLimitUsd' | 'inputPrice' | 'outputPrice', label: string, placeholder?: string) => (
    <Field label={label}>
      <TextInput type="number" min={0} step="any" aria-label={label} placeholder={placeholder} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </Field>
  );

  return (
    <SectionPage title={`Ask ${APP_NAME}`} subtitle="Lets people ask questions in plain words. Each person gets answers only from what they can open.">
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {data && (
        <div className="max-w-2xl space-y-6">
          <form onSubmit={save} className="space-y-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> Let people in this workspace ask questions
            </label>
            <p className="text-xs text-[color:var(--text-muted)]">
              To answer, the records a question needs are sent to {data.provider ? `the AI provider (${data.provider}, ${data.model})` : 'the AI provider'}. Pay, bank details, ID numbers, leave reasons, warnings and grievances are never sent, whoever asks. Other HR and finance records can be, when the person asking may see them.
            </p>
            {!data.provider && <p className="text-xs text-amber-600">No AI provider is set up yet. Choose one in Core, AI.</p>}
            {number('monthlyLimitUsd', 'Monthly limit for the workspace (US dollars)')}
            <div className="grid gap-4 sm:grid-cols-2">
              {number('inputPrice', 'Input price per million tokens (US dollars)', data.price ? String(data.price.input) : 'Not known')}
              {number('outputPrice', 'Output price per million tokens (US dollars)', data.price ? String(data.price.output) : 'Not known')}
            </div>
            <p className="text-xs text-[color:var(--text-muted)]">Leave the prices empty to use the known price of the model. The cost shown here is an estimate from these prices.</p>
            <div className="flex items-center gap-3">
              <PrimaryButton type="submit" disabled={busy}>Save</PrimaryButton>
              {saved && <span role="status" className="text-sm text-emerald-600">Saved</span>}
            </div>
          </form>
          <section className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 text-sm">
            <h2 className="font-semibold">This month: {usd(data.spentUsd)} of {usd(data.monthlyLimitUsd)}</h2>
            {data.usage.length === 0 ? (
              <p className="mt-2 text-[color:var(--text-muted)]">No questions yet.</p>
            ) : (
              <table className="mt-3 w-full">
                <thead className="text-left text-xs text-[color:var(--text-muted)]">
                  <tr><th className="py-1 font-medium">Person</th><th className="py-1 font-medium">Questions</th><th className="py-1 font-medium">Cost</th></tr>
                </thead>
                <tbody>
                  {data.usage.map((u, i) => (
                    <tr key={i} className="border-t border-[color:var(--border-subtle)]"><td className="py-1.5">{u.name}</td><td className="tabular-nums">{u.questions}</td><td className="tabular-nums">{usd(u.costUsd)}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>
      )}
    </SectionPage>
  );
}
