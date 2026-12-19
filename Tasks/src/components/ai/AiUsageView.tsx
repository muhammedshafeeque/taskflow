import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { aiApi, type AiSettings, type AiUsage } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';
const num = (n: number) => n.toLocaleString('en');
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });

export function AiUsageView() {
  const { token } = useAuth();
  const [data, setData] = useState<{ usage: AiUsage; settings: AiSettings } | null>(null);
  const [error, setError] = useState('');
  useLoad(token ? 'ai-usage' : null, async (active) => {
    const [usage, settings] = await Promise.all([aiApi.usage(token!), aiApi.settings(token!)]);
    if (!active()) return;
    if (usage.data && settings.data) setData({ usage: usage.data, settings: settings.data });
    else setError(usage.message ?? settings.message ?? 'Could not load the usage');
  });
  if (!data) return <p role={error ? 'alert' : undefined} className="text-sm text-[color:var(--text-muted)]">{error || 'Loading…'}</p>;
  const { usage, settings } = data;
  const limit = settings.monthlyTokens;
  const share = limit ? Math.min(100, Math.floor((settings.used / limit) * 100)) : 0;
  const most = Math.max(1, ...usage.months.map((m) => m.tokens));
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <section className={card}>
        <h2 className="text-sm font-semibold">This month</h2>
        <p className="mt-1 text-3xl font-semibold tabular-nums">{num(settings.used)}</p>
        <p className="text-xs text-[color:var(--text-muted)]">{limit ? `tokens, ${share}% of the limit of ${num(limit)}` : 'tokens. No limit is set.'}</p>
        {limit !== null && (
          <div role="meter" aria-label="Share of the monthly limit" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share} className="mt-3 h-2 overflow-hidden rounded-full bg-[color:var(--bg-page)]">
            <div className={`h-full rounded-full ${share >= 100 ? 'bg-rose-500' : share >= settings.warnPercent ? 'bg-amber-500' : 'bg-[color:var(--accent)]'}`} style={{ width: `${share}%` }} />
          </div>
        )}
      </section>
      <section className={card}>
        <h2 className="text-sm font-semibold">Tokens per month</h2>
        <ul className="mt-3 space-y-1.5 text-xs">
          {usage.months.map((m) => (
            <li key={m.month} className="grid grid-cols-[5rem_1fr_6rem] items-center gap-3">
              <span className="text-[color:var(--text-muted)]">{monthName(m.month)}</span>
              <span className="h-3"><span className="block h-full rounded-r bg-[color:var(--accent)]" style={{ width: `${(m.tokens / most) * 100}%` }} /></span>
              <span className="text-right tabular-nums">{num(m.tokens)}</span>
            </li>
          ))}
        </ul>
      </section>
      <Breakdown title="By feature, this month" rows={usage.features} />
      <Breakdown title="By person, this month" rows={usage.people} />
    </div>
  );
}

function Breakdown({ title, rows }: { title: string; rows: AiUsage['people'] }) {
  return (
    <section className={card}>
      <h2 className="text-sm font-semibold">{title}</h2>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-[color:var(--text-muted)]">Nothing yet.</p>
      ) : (
        <table className="mt-2 w-full text-sm">
          <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1 font-medium">Name</th><th className="py-1 text-right font-medium">Uses</th><th className="py-1 text-right font-medium">Tokens</th></tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-[color:var(--border-subtle)]"><td className="py-1.5">{r.label}</td><td className="text-right tabular-nums">{num(r.calls)}</td><td className="text-right tabular-nums">{num(r.tokens)}</td></tr>)}</tbody>
        </table>
      )}
    </section>
  );
}
