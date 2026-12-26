import { useEffect, useState } from 'react';
import { coreApi, type Regional, type RegionalSettings } from '../../lib/api';
import { formatDateAs, formatNumber, setRegional } from '../../lib/regional';

const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LANG: Record<string, string> = { en: 'English', 'en-IN': 'English (India)', 'en-GB': 'English (UK)', 'en-US': 'English (US)', ml: 'Malayalam', hi: 'Hindi', ar: 'Arabic', fr: 'French', de: 'German', es: 'Spanish' };

/**
 * AUT-195: date format, number format, first day of the week and language. "workspace" sets the defaults (needs
 * company rights); "mine" sets the person's own choice, with "Workspace default" to follow the workspace.
 */
export default function RegionalFormats({ token, scope, canEdit = true }: { token: string; scope: 'workspace' | 'mine'; canEdit?: boolean }) {
  const [data, setData] = useState<RegionalSettings | null>(null);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    coreApi.getRegional(token).then((r) => r.success && r.data && setData(r.data));
  }, [token]);
  if (!data) return null;

  const values: Partial<Regional> = scope === 'workspace' ? data.workspace : data.mine;
  async function change(key: keyof Regional, raw: string) {
    setMsg('');
    const value = raw === '' ? null : key === 'weekStart' ? Number(raw) : raw;
    const r = scope === 'workspace' ? await coreApi.setWorkspaceRegional({ [key]: value } as Partial<Regional>, token) : await coreApi.setMyRegional({ [key]: value }, token);
    if (!r.success || !r.data) return setMsg(r.message ?? 'Could not save');
    setData(r.data);
    setRegional(r.data.effective);
    setMsg('Saved');
  }

  const sample = new Date(2026, 11, 25);
  const pick = (key: keyof Regional, options: Array<[string, string]>) => (
    <select
      className="h-8 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 text-[13px]"
      disabled={!canEdit}
      value={values[key] === undefined ? '' : String(values[key])}
      onChange={(e) => void change(key, e.target.value)}
    >
      {scope === 'mine' && <option value="">Workspace default</option>}
      {options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
    </select>
  );
  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
      <div>
        <h2 className="text-sm font-semibold">{scope === 'workspace' ? 'Regional formats' : 'My formats'}</h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          {scope === 'workspace' ? 'How dates and numbers are shown to everyone in this workspace. Each person can choose their own in their profile.' : 'How dates and numbers are shown to you. Leave one on Workspace default to follow your workspace.'}
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-[12px]">
        <label className="flex flex-col gap-1">Date format{pick('dateFormat', data.options.dateFormats.map((f) => [f, `${f} (${formatDateAs(sample, f)})`]))}</label>
        <label className="flex flex-col gap-1">Number format{pick('numberFormat', data.options.numberFormats.map((f) => [f, f]))}</label>
        <label className="flex flex-col gap-1">First day of the week{pick('weekStart', data.options.weekStarts.map((d) => [String(d), WEEK[d]]))}</label>
        <label className="flex flex-col gap-1">Language{pick('language', data.options.languages.map((l) => [l, LANG[l] ?? l]))}</label>
      </div>
      <p className="text-[12px] text-[color:var(--text-muted)]">
        Shown now as {formatDateAs(sample, data.effective.dateFormat)} and {formatNumber(1234567.89, { minimumFractionDigits: 2 }, data.effective)}. {msg}
      </p>
    </section>
  );
}
