import { useEffect, useState } from 'react';
import { coreApi, type ExchangeRateSyncSettings } from '../../lib/api';

const PROVIDERS: Record<string, { label: string; key: boolean }> = {
  open_er_api: { label: 'open.er-api.com (free)', key: false },
  frankfurter: { label: 'Frankfurter, European Central Bank (free)', key: false },
  exchangerate_api: { label: 'ExchangeRate-API (API key)', key: true },
  openexchangerates: { label: 'Open Exchange Rates (API key)', key: true },
};

/** AUT-194: keep rates up to date every day from a provider, with currencies that keep a hand-set rate. */
export default function ExchangeRateSync({ token, canManage }: { token: string; canManage: boolean }) {
  const [s, setS] = useState<ExchangeRateSyncSettings | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [locked, setLocked] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    coreApi.getExchangeRateSettings(token).then((r) => {
      if (r.success && r.data) {
        setS(r.data);
        setLocked(r.data.lockedCodes.join(', '));
      }
    });
  }, [token]);

  if (!s) return null;
  const needsKey = PROVIDERS[s.provider]?.key;

  async function save() {
    if (!s) return;
    setBusy(true);
    setMsg('');
    const r = await coreApi.updateExchangeRateSettings(
      { autoSync: s.autoSync, provider: s.provider, syncHour: s.syncHour, staleAfterDays: s.staleAfterDays, lockedCodes: locked.split(/[\s,;]+/).filter(Boolean), ...(apiKey ? { apiKey } : {}) },
      token
    );
    setBusy(false);
    if (!r.success || !r.data) return setMsg(r.message ?? 'Could not save');
    setS(r.data);
    setApiKey('');
    setLocked(r.data.lockedCodes.join(', '));
    setMsg('Saved');
  }

  const field = 'h-8 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 text-[13px]';
  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Daily update</h2>
          <p className="text-[12px] text-[color:var(--text-muted)]">
            Fetch rates against {s.baseCurrencyCode} once a day after the hour you choose, in the company's time zone. Locked currencies keep the rate you set by hand.
          </p>
        </div>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" disabled={!canManage} checked={s.autoSync} onChange={(e) => setS({ ...s, autoSync: e.target.checked })} />
          Update every day
        </label>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 text-[12px]">
        <label className="flex flex-col gap-1">
          Provider
          <select className={field} disabled={!canManage} value={s.provider} onChange={(e) => setS({ ...s, provider: e.target.value as ExchangeRateSyncSettings['provider'] })}>
            {s.providers.map((p) => <option key={p} value={p}>{PROVIDERS[p]?.label ?? p}</option>)}
          </select>
        </label>
        {needsKey && (
          <label className="flex flex-col gap-1">
            API key {s.hasApiKey && <span className="text-[color:var(--text-muted)]">(saved; type to replace)</span>}
            <input className={field} type="password" autoComplete="off" disabled={!canManage} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
        )}
        <label className="flex flex-col gap-1">
          After hour (0 to 23)
          <input className={field} type="number" min={0} max={23} disabled={!canManage} value={s.syncHour} onChange={(e) => setS({ ...s, syncHour: Number(e.target.value) })} />
        </label>
        <label className="flex flex-col gap-1">
          Locked currencies
          <input className={field} placeholder="e.g. AED, SAR" disabled={!canManage} value={locked} onChange={(e) => setLocked(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          Out of date after (days)
          <input className={field} type="number" min={1} max={365} disabled={!canManage} value={s.staleAfterDays} onChange={(e) => setS({ ...s, staleAfterDays: Number(e.target.value) })} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-[12px] text-[color:var(--text-muted)]">
        {canManage && (
          <button type="button" className="btn-primary h-8 px-3 rounded-lg text-[13px]" disabled={busy} onClick={() => void save()}>
            Save
          </button>
        )}
        {s.lastSyncAt && <span>Last update {new Date(s.lastSyncAt).toLocaleString()}</span>}
        {s.lastSyncError && <span className="text-rose-500">Last update failed: {s.lastSyncError}</span>}
        {msg && <span>{msg}</span>}
      </div>
    </section>
  );
}
