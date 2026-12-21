import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { radarApi, type RadarSettingsData, type RadarSignalSetting } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, PrimaryButton, Select, TextInput } from '../moduleKit';
import { RINGS } from './radarFormat';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';

/** What counts as a risk here, and how much. */
export function RadarSettings() {
  const { token } = useAuth();
  const [data, setData] = useState<RadarSettingsData | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useLoad(token ? 'radar-settings' : null, async (active) => {
    const r = await radarApi.settings(token!);
    if (!active()) return;
    if (r.data) setData(r.data);
    else setMessage({ ok: false, text: r.message ?? 'Could not load the settings' });
  });
  if (!data) return <p className="text-sm text-[color:var(--text-muted)]">{message?.text ?? 'Loading…'}</p>;

  const change = (patch: Partial<RadarSettingsData>) => {
    setMessage(null);
    setData({ ...data, ...patch });
  };
  const changeSignal = (key: string, patch: Partial<RadarSignalSetting>) => change({ signals: data.signals.map((s) => (s.key === key ? { ...s, ...patch } : s)) });
  const save = async () => {
    setBusy(true);
    const r = await radarApi.saveSettings({ ...data, signals: data.signals.map((s) => ({ key: s.key, weight: s.weight, params: Object.fromEntries(s.params.map((p) => [p.key, p.value])) })) }, token!);
    setBusy(false);
    if (r.data) setData(r.data);
    setMessage(r.success ? { ok: true, text: 'Saved' } : { ok: false, text: r.message ?? 'Could not save' });
  };
  const reset = () => change({ redScore: 50, amberScore: 25, signals: data.signals.map((s) => ({ ...s, weight: s.defaultWeight, params: s.params.map((p) => ({ ...p, value: p.default })) })) });

  return (
    <div className="max-w-4xl space-y-5">
      <div className={`${card} grid gap-4 sm:grid-cols-2 lg:grid-cols-4`}>
        <Field label="Red from a score of"><TextInput type="number" min={1} max={100} value={data.redScore} onChange={(e) => change({ redScore: Number(e.target.value) })} /></Field>
        <Field label="Amber from a score of"><TextInput type="number" min={1} max={100} value={data.amberScore} onChange={(e) => change({ amberScore: Number(e.target.value) })} /></Field>
        <Field label="Weekly digest">
          <Select value={data.digestEnabled ? 'on' : 'off'} onChange={(e) => change({ digestEnabled: e.target.value === 'on' })}>
            <option value="on">On</option>
            <option value="off">Off</option>
          </Select>
        </Field>
        <Field label="Digest day">
          <Select value={data.digestWeekday} disabled={!data.digestEnabled} onChange={(e) => change({ digestWeekday: Number(e.target.value) })}>
            {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </Select>
        </Field>
        <p className="text-xs text-[color:var(--text-muted)] sm:col-span-2 lg:col-span-4">The digest goes to everyone who may open the radar, with only the risks they can see. Each person chooses how in their notification settings.</p>
      </div>
      {RINGS.map((ring) => (
        <section key={ring.id} className={card}>
          <h2 className="mb-3 text-sm font-semibold">{ring.label}</h2>
          <div className="divide-y divide-[color:var(--border-subtle)]">
            {data.signals.filter((s) => s.ring === ring.id).map((s) => (
              <div key={s.key} className="grid gap-3 py-3 first:pt-0 last:pb-0 md:grid-cols-[1fr_280px]">
                <div>
                  <div className="text-sm font-medium">{s.label}{s.weight === 0 && <span className="ml-2 text-xs font-normal text-[color:var(--text-muted)]">off</span>}</div>
                  <p className="text-xs text-[color:var(--text-muted)]">{s.description}</p>
                </div>
                <div className="space-y-2">
                  <NumberRow label="Weight (0 to 100, 0 is off)" name={`${s.label}: weight`} value={s.weight} min={0} max={100} onChange={(weight) => changeSignal(s.key, { weight })} />
                  {s.params.map((p) => (
                    <NumberRow key={p.key} label={p.label} name={`${s.label}: ${p.label}`} value={p.value} min={p.min} max={p.max} onChange={(value) => changeSignal(s.key, { params: s.params.map((x) => (x.key === p.key ? { ...x, value } : x)) })} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <PrimaryButton onClick={save} disabled={busy}>Save</PrimaryButton>
        <GhostButton onClick={reset}>Back to the defaults</GhostButton>
        {message && <span role="status" className={`text-sm ${message.ok ? 'text-[color:var(--text-muted)]' : 'text-rose-500'}`}>{message.text}</span>}
      </div>
    </div>
  );
}

function NumberRow({ label, name, value, min, max, onChange }: { label: string; name: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  return (
    <label className="flex items-center justify-between gap-3 text-xs text-[color:var(--text-muted)]">
      {label}
      <span className="w-20 shrink-0"><TextInput type="number" aria-label={name} min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} /></span>
    </label>
  );
}
