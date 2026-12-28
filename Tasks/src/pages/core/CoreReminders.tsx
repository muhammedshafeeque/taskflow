import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { coreApi, type ReminderSetting } from '../../lib/api';

const UNIT: Record<string, string> = { minutes: 'min', hours: 'h', days: 'days' };

/**
 * AUT-242: when each reminder is sent in this workspace. Only reminders of modules that are turned on are shown, and
 * each module's admins can change their own. A value left at its default is not stored, so it follows later defaults.
 */
export default function CoreReminders() {
  const { token } = useAuth();
  const [rows, setRows] = useState<ReminderSetting[] | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    coreApi.getReminders(token).then((r) => (r.success && r.data ? setRows(r.data) : setError(r.message ?? 'Could not load reminders')));
  }, [token]);

  async function save(change: { key: string; enabled?: boolean; params?: Record<string, number>; days?: number[] }) {
    if (!token) return;
    setMsg('');
    setError('');
    const r = await coreApi.saveReminders({ reminders: [change] }, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setRows(r.data);
    setMsg('Saved');
  }

  if (error && !rows) return <div className="p-6 text-sm text-[color:var(--color-danger)]">{error}</div>;
  if (!rows) return <div className="p-6 text-sm text-[color:var(--text-muted)]">Loading…</div>;

  return (
    <div className="p-6 max-w-4xl space-y-4">
      <div>
        <h1 className="text-lg font-semibold">Reminders</h1>
        <p className="text-[13px] text-[color:var(--text-muted)]">
          Choose when each reminder goes out in this workspace. Changing a timing never sends a reminder twice for the same date. Contract renewal reminders are set in Contracts settings.
        </p>
      </div>
      {(msg || error) && <p className={`text-[12px] ${error ? 'text-[color:var(--color-danger)]' : 'text-[color:var(--text-muted)]'}`}>{error || msg}</p>}
      {rows.map((r) => (
        <section key={r.key} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold">{r.label}</h2>
              <p className="text-[12px] text-[color:var(--text-muted)]">{r.description}</p>
            </div>
            <label className="flex items-center gap-2 text-[12px] shrink-0">
              <input type="checkbox" checked={r.enabled} disabled={!r.canChange} onChange={(e) => void save({ key: r.key, enabled: e.target.checked })} />
              On
            </label>
          </div>
          {(r.params.length > 0 || r.days) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[12px]">
              {r.params.map((p) => (
                <label key={p.key} className="flex flex-col gap-1">
                  {p.label}
                  <span className="flex items-center gap-2">
                    <input
                      type="number"
                      className="h-8 w-28 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2"
                      defaultValue={p.value}
                      min={p.min}
                      max={p.max}
                      disabled={!r.canChange || !r.enabled}
                      onBlur={(e) => Number(e.target.value) !== p.value && void save({ key: r.key, params: { [p.key]: Number(e.target.value) } })}
                    />
                    <span className="text-[color:var(--text-muted)]">{UNIT[p.unit] ?? p.unit} · default {p.default}</span>
                  </span>
                </label>
              ))}
              {r.days && (
                <label className="flex flex-col gap-1">
                  {r.days.label}
                  <input
                    className="h-8 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2"
                    defaultValue={r.days.value.join(', ')}
                    disabled={!r.canChange || !r.enabled}
                    onBlur={(e) => {
                      const days = e.target.value.split(/[\s,]+/).filter(Boolean).map(Number);
                      if (days.join() !== r.days!.value.join()) void save({ key: r.key, days });
                    }}
                  />
                  <span className="text-[color:var(--text-muted)]">Separate with commas · default {r.days.default.join(', ')}</span>
                </label>
              )}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
