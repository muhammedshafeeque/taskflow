import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { guardApi, type GuardDetectorSetting, type GuardLevel, type GuardSettingsData } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, PrimaryButton, Select, TextArea, TextInput } from '../moduleKit';
import { PersonSelect } from '../people';
import { AREAS, LEVELS } from './guardFormat';

const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';
const NOBODY = [{ value: '', label: 'Nobody' }];

/** Which checks run, how strict they are and who gets the alerts. */
export function GuardSettings() {
  const { token } = useAuth();
  const [data, setData] = useState<GuardSettingsData | null>(null);
  const [codes, setCodes] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const show = (d: GuardSettingsData) => {
    setData(d);
    setCodes(d.moneyPermissions.join('\n'));
  };
  useLoad(token ? 'guard-settings' : null, async (active) => {
    const r = await guardApi.settings(token!);
    if (!active()) return;
    if (r.data) show(r.data);
    else setMessage({ ok: false, text: r.message ?? 'Could not load the settings' });
  });
  if (!data) return <p className="text-sm text-[color:var(--text-muted)]">{message?.text ?? 'Loading…'}</p>;

  const change = (patch: Partial<GuardSettingsData>) => {
    setMessage(null);
    setData({ ...data, ...patch });
  };
  const changeOne = (key: string, patch: Partial<GuardDetectorSetting>) => change({ detectors: data.detectors.map((d) => (d.key === key ? { ...d, ...patch } : d)) });
  const save = async () => {
    setBusy(true);
    const r = await guardApi.saveSettings(
      {
        lookbackDays: data.lookbackDays,
        moneyPermissions: codes.split(/[\s,]+/).filter(Boolean),
        financeOwnerId: data.financeOwnerId,
        accessOwnerId: data.accessOwnerId,
        detectors: data.detectors.map((d) => ({ key: d.key, enabled: d.enabled, level: d.level, params: Object.fromEntries(d.params.map((p) => [p.key, p.value])) })),
      },
      token!
    );
    setBusy(false);
    if (r.data) show(r.data);
    setMessage(r.success ? { ok: true, text: 'Saved' } : { ok: false, text: r.message ?? 'Could not save' });
  };

  return (
    <div className="max-w-4xl space-y-5">
      <div className={`${card} grid gap-4 sm:grid-cols-3`}>
        <Field label="Owner of new money alerts"><PersonSelect aria-label="Owner of new money alerts" value={data.financeOwnerId ?? ''} onChange={(v) => change({ financeOwnerId: v || null })} people={data.financeReviewers} specialOptions={NOBODY} clearValue="" /></Field>
        <Field label="Owner of new access alerts"><PersonSelect aria-label="Owner of new access alerts" value={data.accessOwnerId ?? ''} onChange={(v) => change({ accessOwnerId: v || null })} people={data.accessReviewers} specialOptions={NOBODY} clearValue="" /></Field>
        <Field label="Days to look back"><TextInput type="number" min={7} max={365} value={data.lookbackDays} onChange={(e) => change({ lookbackDays: Number(e.target.value) })} /></Field>
        <p className="text-xs text-[color:var(--text-muted)] sm:col-span-3">An owner never gets an alert they are involved in. Who can review alerts is set by the Control guard permissions on roles.</p>
      </div>
      {AREAS.map((area) => (
        <section key={area.id} className={card}>
          <h2 className="mb-3 text-sm font-semibold">{area.label}</h2>
          <div className="divide-y divide-[color:var(--border-subtle)]">
            {data.detectors.filter((d) => d.area === area.id).map((d) => (
              <div key={d.key} className="grid gap-3 py-3 first:pt-0 last:pb-0 md:grid-cols-[1fr_280px]">
                <label className="flex items-start gap-3">
                  <input type="checkbox" className="mt-1" aria-label={d.label} checked={d.enabled} onChange={(e) => changeOne(d.key, { enabled: e.target.checked })} />
                  <span>
                    <span className="text-sm font-medium">{d.label}</span>
                    <span className="block text-xs text-[color:var(--text-muted)]">{d.description}</span>
                  </span>
                </label>
                <div className={`space-y-2 ${d.enabled ? '' : 'opacity-50'}`}>
                  <Row label="Risk level">
                    <Select aria-label={`${d.label}: risk level`} disabled={!d.enabled} value={d.level} onChange={(e) => changeOne(d.key, { level: e.target.value as GuardLevel })}>
                      {LEVELS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
                    </Select>
                  </Row>
                  {d.params.map((p) => (
                    <Row key={p.key} label={p.label}>
                      <TextInput type="number" aria-label={`${d.label}: ${p.label}`} disabled={!d.enabled} min={p.min} max={p.max} value={p.value} onChange={(e) => changeOne(d.key, { params: d.params.map((x) => (x.key === p.key ? { ...x, value: Number(e.target.value) } : x)) })} />
                    </Row>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
      <section className={card}>
        <Field label="Permissions that move money"><TextArea rows={7} value={codes} onChange={(e) => { setMessage(null); setCodes(e.target.value); }} /></Field>
        <p className="mt-1 text-xs text-[color:var(--text-muted)]">One permission code per line, or the start of one. Rights that only let someone look are never counted. Leave it empty for the built-in list.</p>
      </section>
      <div className="flex flex-wrap items-center gap-3">
        <PrimaryButton onClick={save} disabled={busy}>Save</PrimaryButton>
        <GhostButton onClick={() => change({ lookbackDays: 90, detectors: data.detectors.map((d) => ({ ...d, enabled: true, params: d.params.map((p) => ({ ...p, value: p.default })) })) })}>Back to the default limits</GhostButton>
        {message && <span role="status" className={`text-sm ${message.ok ? 'text-[color:var(--text-muted)]' : 'text-rose-500'}`}>{message.text}</span>}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs text-[color:var(--text-muted)]">
      {label}
      <span className="w-28 shrink-0">{children}</span>
    </div>
  );
}
