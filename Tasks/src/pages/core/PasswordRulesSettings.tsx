import { useState } from 'react';
import { api } from '../../lib/api';
import { PrimaryButton, TextInput } from '../../components/moduleKit';
import { useLoad } from '../../lib/useLoad';

/** Core → Security: password rules for staff and portal users (AUT-175). */

type Kind = 'upper' | 'lower' | 'digit' | 'symbol';
type Rules = { minLength: number; require: Kind[]; checkBreached: boolean; history: number; maxAgeDays: number };
const KINDS: Array<[Kind, string]> = [
  ['upper', 'A capital letter'],
  ['lower', 'A small letter'],
  ['digit', 'A number'],
  ['symbol', 'A symbol'],
];

export default function PasswordRulesSettings({ token, canManage }: { token: string | null; canManage: boolean }) {
  const [rules, setRules] = useState<Rules | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useLoad(token ? 'core-password-rules' : null, async (active) => {
    const r = await api.get<{ passwordRules: Rules }>('/core/preferences', token!);
    if (!active()) return;
    if (r.success && r.data?.passwordRules) setRules(r.data.passwordRules);
    else setError(r.message ?? 'Could not load the password rules');
  });

  const set = (patch: Partial<Rules>) => {
    setRules((r) => (r ? { ...r, ...patch } : r));
    setSaved(false);
  };
  async function save() {
    if (!token || !rules) return;
    setBusy(true);
    setError('');
    const r = await api.patch<{ passwordRules: Rules }>('/core/preferences', { passwordRules: rules }, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setRules(r.data.passwordRules);
    setSaved(true);
  }

  const disabled = !canManage || !rules;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 max-w-3xl space-y-4">
      <div>
        <h2 className="text-sm font-semibold">Password rules</h2>
        <p className="mt-1 text-[13px] text-[color:var(--text-muted)]">
          For staff and customer portal users, whenever a password is chosen: signing up, changing, setting or resetting it. Existing passwords keep working until they
          are changed or expire.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="text-sm">
          <span className="block font-medium">Minimum length</span>
          <TextInput type="number" min={8} max={64} aria-label="Minimum length" value={rules?.minLength ?? ''} disabled={disabled} onChange={(e) => set({ minLength: Number(e.target.value) })} />
        </label>
        <label className="text-sm">
          <span className="block font-medium">Recent passwords that can't be reused</span>
          <TextInput type="number" min={0} max={24} aria-label="Recent passwords that can't be reused" value={rules?.history ?? ''} disabled={disabled} onChange={(e) => set({ history: Number(e.target.value) })} />
        </label>
        <label className="text-sm">
          <span className="block font-medium">Expire after (days, 0 = never)</span>
          <TextInput type="number" min={0} max={730} aria-label="Expire after days" value={rules?.maxAgeDays ?? ''} disabled={disabled} onChange={(e) => set({ maxAgeDays: Number(e.target.value) })} />
        </label>
      </div>
      <fieldset className="text-sm">
        <legend className="font-medium">Must include</legend>
        <div className="mt-1 flex flex-wrap gap-4">
          {KINDS.map(([k, label]) => (
            <label key={k} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(rules?.require.includes(k))}
                disabled={disabled}
                onChange={(e) => rules && set({ require: e.target.checked ? [...rules.require, k] : rules.require.filter((x) => x !== k) })}
              />
              {label}
            </label>
          ))}
        </div>
        <p className="mt-1 text-[12px] text-[color:var(--text-muted)]">Length matters more than mixing kinds of characters, so most companies leave these off.</p>
      </fieldset>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={Boolean(rules?.checkBreached)} disabled={disabled} onChange={(e) => set({ checkBreached: e.target.checked })} />
        <span>
          <span className="font-medium">Refuse passwords known from data breaches</span>
          <span className="block text-[12px] text-[color:var(--text-muted)]">
            Checked with the Pwned Passwords service. Only the first five characters of a scrambled copy of the password leave the server, never the password.
          </span>
        </span>
      </label>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {canManage && (
        <div className="flex items-center gap-3">
          <PrimaryButton onClick={save} disabled={busy || !rules}>
            Save password rules
          </PrimaryButton>
          {saved && <span className="text-sm text-emerald-600">Saved</span>}
        </div>
      )}
    </div>
  );
}
