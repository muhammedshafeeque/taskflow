import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { aiApi, type AiFeature, type AiSettings } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, PrimaryButton, Select, TextArea, TextInput } from '../moduleKit';
import { forgetAiStatus } from './aiStatus';
import { APP_NAME } from '../../brand';

const card = 'space-y-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';
const muted = 'text-xs text-[color:var(--text-muted)]';
const num = (n: number) => n.toLocaleString('en');
const text = (n: number | null) => (n === null ? '' : String(n));

type Form = {
  enabled: boolean; provider: string; model: string; apiKey: string; removeKey: boolean; regionNote: string; monthlyTokens: string; warnPercent: string; extraFields: string; logBodies: boolean; keepDays: string;
  features: Partial<Record<AiFeature, { enabled: boolean; monthlyTokens: string }>>;
};
const formOf = (s: AiSettings): Form => ({
  enabled: s.enabled, provider: s.provider ?? '', model: s.model, apiKey: '', removeKey: false, regionNote: s.regionNote, monthlyTokens: text(s.monthlyTokens), warnPercent: String(s.warnPercent),
  extraFields: s.extraFields.join('\n'), logBodies: s.logBodies, keepDays: String(s.keepDays), features: Object.fromEntries(s.features.map((f) => [f.key, { enabled: f.enabled, monthlyTokens: text(f.monthlyTokens) }])),
});

export function AiSettingsForm() {
  const { token } = useAuth();
  const [data, setData] = useState<AiSettings | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useLoad(token ? 'ai-settings' : null, async (active) => {
    const r = await aiApi.settings(token!);
    if (!active()) return;
    if (r.success && r.data) {
      setData(r.data);
      setForm(formOf(r.data));
    } else setError(r.message ?? 'Could not load the settings');
  });
  if (!data || !form) return <p role={error ? 'alert' : undefined} className="text-sm text-[color:var(--text-muted)]">{error || 'Loading…'}</p>;

  const set = (patch: Partial<Form>) => {
    setForm({ ...form, ...patch });
    setSaved(false);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setSaved(false);
    const { apiKey, removeKey, extraFields, features, ...rest } = form;
    const r = await aiApi.saveSettings({ ...rest, provider: form.provider || null, ...(apiKey ? { apiKey } : removeKey ? { apiKey: null } : {}), extraFields: extraFields.split(/[\n,]/), features: Object.entries(features).map(([key, f]) => ({ key, ...f })) }, token!);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    forgetAiStatus();
    setData(r.data);
    setForm(formOf(r.data));
    setSaved(true);
  };
  const provider = data.providers.find((p) => p.id === form.provider);
  const keyKept = data.apiKeyLast4 && form.provider === (data.provider ?? '') && !form.removeKey;

  return (
    <form onSubmit={save} className="max-w-3xl space-y-6">
      <section className={card}>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Use AI in this workspace
        </label>
        <p className={muted}>{data.active ? `In use now: ${data.active.model} (${data.active.provider}).` : 'No AI provider is ready, so every AI feature is hidden.'}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Provider">
            <Select value={form.provider} onChange={(e) => set({ provider: e.target.value, model: '', apiKey: '', removeKey: false })}>
              <option value="">{data.serverProvider ? `The server's (${data.serverProvider.provider})` : "The server's (none set up)"}</option>
              {data.providers.map((p) => <option key={p.id} value={p.id}>{p.id}{p.onServer ? '' : ' (needs your own key)'}</option>)}
            </Select>
          </Field>
          <Field label="Model">
            <TextInput value={form.model} placeholder={provider?.defaultModel ?? data.serverProvider?.model ?? ''} onChange={(e) => set({ model: e.target.value })} />
          </Field>
        </div>
        {provider && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-1">
              <Field label={`Your own ${provider.id} key${provider.onServer ? ' (optional)' : ''}`}>
                <TextInput type="password" autoComplete="off" value={form.apiKey} placeholder={keyKept ? `Saved, ends in ${data.apiKeyLast4}` : 'Uses the key of the server'} onChange={(e) => set({ apiKey: e.target.value, removeKey: false })} />
              </Field>
            </div>
            {keyKept && <GhostButton type="button" onClick={() => set({ removeKey: true, apiKey: '' })}>Remove the key</GhostButton>}
          </div>
        )}
        <Field label="Where the data is processed">
          <TextInput value={form.regionNote} maxLength={300} placeholder="e.g. Processed in the EU, not used for training" onChange={(e) => set({ regionNote: e.target.value })} />
        </Field>
        <p className={muted}>People see this note next to AI text. It only informs them: the region itself is set with the provider.</p>
      </section>

      <section className={card}>
        <h2 className="text-sm font-semibold">Monthly limit</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Tokens for the whole workspace"><TextInput type="number" min={1} value={form.monthlyTokens} placeholder="No limit" onChange={(e) => set({ monthlyTokens: e.target.value })} /></Field>
          <Field label="Warn at (percent)"><TextInput type="number" min={1} max={100} value={form.warnPercent} onChange={(e) => set({ warnPercent: e.target.value })} /></Field>
        </div>
        <p className={muted}>{num(data.used)} tokens used this month. At the limit AI stops until next month; a request already running is finished first. A thousand tokens is about 750 words.</p>
      </section>

      <section className={card}>
        <h2 className="text-sm font-semibold">Features</h2>
        <ul className="divide-y divide-[color:var(--border-subtle)]">
          {data.features.map((f) => {
            const now = form.features[f.key] ?? { enabled: f.enabled, monthlyTokens: text(f.monthlyTokens) };
            const change = (patch: Partial<typeof now>) => set({ features: { ...form.features, [f.key]: { ...now, ...patch } } });
            return (
              <li key={f.key} className="flex flex-wrap items-start gap-4 py-3">
                <div className="min-w-64 flex-1">
                  <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={now.enabled} onChange={(e) => change({ enabled: e.target.checked })} /> {f.label}</label>
                  <p className={`${muted} pl-6`}>{f.description} Sends: {f.sends}</p>
                  {f.key === 'ask' && <p className={`${muted} pl-6`}>It also has a limit in dollars. <Link to="/core/ask" className="text-[color:var(--accent)] hover:underline">Open its settings</Link></p>}
                </div>
                <div className="w-44">
                  <TextInput type="number" min={1} aria-label={`Monthly tokens for ${f.label}`} placeholder="No own limit" value={now.monthlyTokens} onChange={(e) => change({ monthlyTokens: e.target.value })} />
                  <p className={`${muted} mt-1`}>{num(f.used)} used</p>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section className={card}>
        <h2 className="text-sm font-semibold">Never sent to AI</h2>
        <p className="text-sm">{data.neverSent.join(', ')}.</p>
        <p className={muted}>Such fields are left out of records. In free text, what looks like one is replaced by a stand-in and put back in the answer. Text can always say something in a way no check recognises, so turn a feature off if its text must not leave {APP_NAME} at all.</p>
        <Field label="More fields to hold back, one per line">
          <TextArea rows={3} value={form.extraFields} placeholder="marginPercent" onChange={(e) => set({ extraFields: e.target.value })} />
        </Field>
      </section>

      <section className={card}>
        <h2 className="text-sm font-semibold">Activity log</h2>
        <Field label="Keep it for (days)"><TextInput type="number" min={1} max={3650} value={form.keepDays} onChange={(e) => set({ keepDays: e.target.value })} className="!w-40" /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.logBodies} onChange={(e) => set({ logBodies: e.target.checked })} /> Also keep the text sent and received</label>
        <p className={muted}>The text is kept as it was sent, with stand-ins for private details, and can be read only by people who may open the record. Questions to Ask {APP_NAME} and meeting notes are personal and are never kept here.</p>
      </section>

      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      <div className="flex items-center gap-3">
        <PrimaryButton type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save'}</PrimaryButton>
        {saved && <span role="status" className="text-sm text-emerald-600">Saved</span>}
      </div>
    </form>
  );
}
