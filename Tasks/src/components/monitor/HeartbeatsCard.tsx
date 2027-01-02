import { useCallback, useEffect, useState } from 'react';
import { monitorApi, type MonitorHeartbeat, type MonitorHeartbeatPing } from '../../lib/api';
import { StatusPill } from '../moduleKit';

const inputClass =
  'h-9 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2.5 text-[13px] text-[color:var(--text-primary)]';

const TONE: Record<MonitorHeartbeat['status'], 'green' | 'amber' | 'red' | 'slate'> = { up: 'green', late: 'amber', failed: 'red', new: 'slate' };
const STATUS_LABEL: Record<MonitorHeartbeat['status'], string> = { up: 'Up', late: 'Late', failed: 'Failed', new: 'Waiting for first ping' };

function when(v?: string) {
  return v ? new Date(v).toLocaleString() : '—';
}

/** Heartbeat checks for cron jobs and workers (AUT-423): each job pings its URL, and a late or failed run alerts. */
export default function HeartbeatsCard({ projectId, token, canManage, apiBase }: { projectId: string; token: string; canManage: boolean; apiBase: string }) {
  const [rows, setRows] = useState<MonitorHeartbeat[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [pings, setPings] = useState<MonitorHeartbeatPing[]>([]);
  const [form, setForm] = useState({ name: '', type: 'interval' as 'interval' | 'cron', intervalMinutes: '60', cron: '0 2 * * *', timezone: 'Asia/Kolkata', graceMinutes: '5' });
  const [error, setError] = useState('');

  const load = useCallback(() => {
    monitorApi.heartbeats(projectId, token).then((r) => {
      if (r.success && r.data) setRows(r.data);
    });
  }, [projectId, token]);
  useEffect(() => {
    load();
    const t = window.setInterval(load, 15000);
    return () => window.clearInterval(t);
  }, [load]);
  useEffect(() => {
    if (!open) return;
    monitorApi.heartbeatPings(projectId, open, token).then((r) => setPings(r.success && r.data ? r.data : []));
  }, [open, projectId, token, rows]);

  const urlOf = (hb: MonitorHeartbeat) => `${apiBase.replace(/\/api$/, '')}${hb.pingPath ?? `/api/monitor/heartbeat/${hb.token}`}`;

  return (
    <div className="space-y-3">
      <h3 className="text-[12px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">Job heartbeats</h3>
      <p className="text-[12px] text-[color:var(--text-muted)]">
        A job calls its URL when it finishes (add /start when it begins, /fail when it fails). A late or failed run raises the “Job heartbeat late or failed” alert.
      </p>
      {canManage && (
        <form
          className="grid gap-2 sm:grid-cols-[1fr_7rem_1fr_5rem_auto]"
          onSubmit={(e) => {
            e.preventDefault();
            setError('');
            monitorApi
              .createHeartbeat(
                projectId,
                {
                  name: form.name,
                  schedule: form.type === 'cron' ? { type: 'cron', cron: form.cron, timezone: form.timezone } : { type: 'interval', intervalMinutes: Number(form.intervalMinutes) },
                  graceMinutes: Number(form.graceMinutes),
                },
                token
              )
              .then((r) => {
                if (r.success) {
                  setForm((f) => ({ ...f, name: '' }));
                  load();
                } else setError(r.message || 'Could not add heartbeat');
              });
          }}
        >
          <input className={inputClass} placeholder="Nightly backup" aria-label="Heartbeat name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <select className={inputClass} aria-label="Schedule type" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as 'interval' | 'cron' })}>
            <option value="interval">Every N min</option>
            <option value="cron">Cron</option>
          </select>
          {form.type === 'interval' ? (
            <input className={inputClass} aria-label="Minutes between runs" value={form.intervalMinutes} onChange={(e) => setForm({ ...form, intervalMinutes: e.target.value })} />
          ) : (
            <span className="flex gap-2">
              <input className={`${inputClass} w-32`} aria-label="Cron schedule" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
              <input className={`${inputClass} w-32`} aria-label="Time zone" value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
            </span>
          )}
          <input className={inputClass} aria-label="Grace minutes" title="Grace minutes" value={form.graceMinutes} onChange={(e) => setForm({ ...form, graceMinutes: e.target.value })} />
          <button type="submit" className="btn-primary btn-primary-sm h-9">Add</button>
        </form>
      )}
      {error && <p className="text-sm text-rose-400">{error}</p>}
      {rows.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">No heartbeats yet.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((hb) => (
            <li key={hb._id} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-[13px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <span className="font-medium">{hb.name}</span>
                  <StatusPill label={STATUS_LABEL[hb.status] ?? hb.status} tone={TONE[hb.status] ?? 'slate'} />
                  <span className="text-[11px] text-[color:var(--text-muted)]">
                    {hb.schedule.type === 'cron' ? `${hb.schedule.cron} (${hb.schedule.timezone || 'UTC'})` : `every ${hb.schedule.intervalMinutes} min`} · grace {hb.graceMinutes ?? 5} min
                  </span>
                </span>
                <span className="flex gap-3 text-[12px]">
                  <button type="button" className="text-cyan-300" onClick={() => setOpen(open === hb._id ? null : hb._id)}>
                    {open === hb._id ? 'Hide pings' : 'Pings'}
                  </button>
                  {canManage && (
                    <button type="button" className="text-rose-400" onClick={() => monitorApi.deleteHeartbeat(projectId, hb._id, token).then(load)}>
                      Remove
                    </button>
                  )}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                Last ping {when(hb.lastPingAt)} · next due {when(hb.nextDueAt)}
                {hb.lastDurationMs != null ? ` · last run ${Math.round(hb.lastDurationMs / 1000)} s` : ''}
                {hb.missedRuns ? ` · ${hb.missedRuns} missed run${hb.missedRuns === 1 ? '' : 's'}` : ''}
              </p>
              <code className="mt-1 block break-all text-[11px] text-[color:var(--text-muted)]">curl -fsS {urlOf(hb)}</code>
              {open === hb._id && (
                <ul className="mt-2 space-y-1 text-[11px]">
                  {pings.length === 0 && <li className="text-[color:var(--text-muted)]">No pings yet.</li>}
                  {pings.map((p) => (
                    <li key={p._id} className={p.kind === 'fail' || p.kind === 'missed' ? 'text-rose-400' : 'text-[color:var(--text-muted)]'}>
                      {when(p.timestamp)} · {p.kind}
                      {p.durationMs != null ? ` · ${Math.round(p.durationMs / 1000)} s` : ''}
                      {p.message ? ` · ${p.message}` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
