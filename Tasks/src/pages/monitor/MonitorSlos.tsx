import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorSloKind, type MonitorSloStatus, type MonitorUptimeHistory } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { monitorInputClass } from './MonitorWorkspace';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import MiniLineChart from '../../components/monitor/MiniLineChart';
import { useLoad } from '../../lib/useLoad';
import { thisMonth } from './sloMonth';

type Check = { _id: string; name: string; url?: string };
type Form = { _id?: string; name: string; kind: MonitorSloKind; target: string; thresholdMs: string; checkId: string };

const EMPTY: Form = { name: '', kind: 'uptime', target: '99.9', thresholdMs: '2000', checkId: '' };
const DEFAULT_TARGET: Record<MonitorSloKind, string> = { uptime: '99.9', latency: '95', error_rate: '99' };
const KIND_LABEL: Record<MonitorSloKind, string> = { uptime: 'Uptime', latency: 'Response time', error_rate: 'Error rate' };

const pct = (v: number | null) => (v == null ? 'No data yet' : `${Number(v.toFixed(3))}%`);

function BudgetBar({ left }: { left: number }) {
  const width = Math.max(0, Math.min(100, left));
  const tone = left < 0 ? 'bg-rose-500' : left < 25 ? 'bg-amber-400' : 'bg-emerald-500';
  return (
    <div className="h-2 w-full rounded-full bg-[color:var(--surface-2,rgba(255,255,255,0.08))]" aria-label={`Error budget left ${left}%`}>
      <div className={`h-2 rounded-full ${tone}`} style={{ width: `${left < 0 ? 100 : width}%` }} />
    </div>
  );
}

/** SLO dashboard (AUT-431): each objective's value this month, its target and the error budget left, plus uptime by month. */
export default function MonitorSlos() {
  const { token, user } = useAuth();
  const { projectId, project } = useMonitorWorkspace();
  const canManage = canAny(user, 'taskflow.monitor.uptime.manage');
  const [month, setMonth] = useState(thisMonth());
  const [slos, setSlos] = useState<MonitorSloStatus[]>([]);
  const [tz, setTz] = useState('');
  const [checks, setChecks] = useState<Check[]>([]);
  const [history, setHistory] = useState<MonitorUptimeHistory | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [msg, setMsg] = useState('');

  const { reload } = useLoad(token && projectId ? `${token}|${projectId}|slos|${month}` : null, async (active) => {
    const [r, c, h] = await Promise.all([monitorApi.slos(projectId, token!, month), monitorApi.uptime(projectId, token!), monitorApi.uptimeHistory(projectId, token!)]);
    if (!active()) return;
    if (r.success && r.data) {
      setSlos(r.data.slos);
      setTz(r.data.timeZone);
    }
    if (c.success && Array.isArray(c.data)) setChecks(c.data as Check[]);
    if (h.success && h.data) setHistory(h.data);
  });

  const save = async () => {
    if (!form || !token) return;
    const body: Record<string, unknown> = { kind: form.kind, target: Number(form.target) };
    if (form.name.trim()) body.name = form.name.trim();
    if (form.kind === 'latency') body.thresholdMs = Number(form.thresholdMs);
    if (form.kind === 'uptime') body.checkId = form.checkId || null;
    const r = form._id ? await monitorApi.updateSlo(projectId, form._id, body, token) : await monitorApi.createSlo(projectId, body, token);
    setMsg(r.success ? 'Saved' : r.message || 'Save failed');
    if (r.success) {
      setForm(null);
      reload();
    }
  };

  const remove = async (s: MonitorSloStatus) => {
    if (!token || !window.confirm(`Delete the SLO "${s.name}" and its history?`)) return;
    const r = await monitorApi.deleteSlo(projectId, s._id, token);
    setMsg(r.success ? 'Deleted' : r.message || 'Delete failed');
    reload();
  };

  const checkName = (id: string | null) => (id ? checks.find((c) => c._id === id)?.name ?? 'One check' : 'All uptime checks');
  const months = history?.months.slice(-12) ?? [];

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader eyebrow={project?.key ?? 'Monitor'} title="SLOs" subtitle="Targets for uptime, response time and errors, with the error budget left this month." accent="#34d399" />
      <SectionCard title="Objectives" description={tz ? `Days are counted in ${tz}.` : undefined}>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-[12px]">
          <label className="flex items-center gap-2">
            <span className="text-[color:var(--text-muted)]">Month</span>
            <input type="month" className={monitorInputClass} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
          </label>
          {canManage && (
            <button type="button" className="btn-primary btn-primary-sm" onClick={() => setForm({ ...EMPTY })}>
              Add SLO
            </button>
          )}
          {msg && <span className="text-[color:var(--text-muted)]">{msg}</span>}
        </div>
        {form && (
          <form
            className="mb-4 grid gap-2 rounded-lg border border-[color:var(--border-subtle)] p-3 text-[12px] sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label className="flex flex-col gap-1">
              <span>Kind</span>
              <select
                className={monitorInputClass}
                value={form.kind}
                onChange={(e) => {
                  const kind = e.target.value as MonitorSloKind;
                  setForm({ ...form, kind, target: DEFAULT_TARGET[kind] });
                }}
                disabled={Boolean(form._id)}
              >
                <option value="uptime">Uptime</option>
                <option value="latency">Response time</option>
                <option value="error_rate">Error rate</option>
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>Name</span>
              <input className={monitorInputClass} value={form.name} placeholder="Leave empty to use the objective" onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1">
              <span>{form.kind === 'latency' ? 'Share of requests under the limit (%)' : form.kind === 'error_rate' ? 'Share of requests without errors (%)' : 'Uptime target (%)'}</span>
              <input className={monitorInputClass} type="number" step="0.001" min={1} max={100} value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} required />
            </label>
            {form.kind === 'latency' && (
              <label className="flex flex-col gap-1">
                <span>Response time limit (ms)</span>
                <input className={monitorInputClass} type="number" min={1} value={form.thresholdMs} onChange={(e) => setForm({ ...form, thresholdMs: e.target.value })} required />
              </label>
            )}
            {form.kind === 'uptime' && (
              <label className="flex flex-col gap-1">
                <span>Uptime check</span>
                <select className={monitorInputClass} value={form.checkId} onChange={(e) => setForm({ ...form, checkId: e.target.value })}>
                  <option value="">All checks in this project</option>
                  {checks.map((c) => (
                    <option key={c._id} value={c._id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <p className="text-[11px] text-[color:var(--text-muted)] sm:col-span-2">
              {form.kind === 'latency'
                ? 'A 95% target with a 2000 ms limit means p95 response under 2 s.'
                : form.kind === 'error_rate'
                  ? 'A 99% target means an error rate under 1%. Requests answered with a 5xx count as errors.'
                  : 'Each passed uptime check counts as good.'}
            </p>
            <div className="flex gap-2 sm:col-span-2">
              <button type="submit" className="btn-primary btn-primary-sm">
                Save
              </button>
              <button type="button" className="text-[color:var(--text-muted)]" onClick={() => setForm(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
        {slos.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-[color:var(--text-muted)]">No SLOs yet. Add one to track uptime, response time or errors against a target.</p>
        ) : (
          <ul className="grid gap-3 md:grid-cols-2">
            {slos.map((s) => (
              <li key={s._id} className="rounded-lg border border-[color:var(--border-subtle)] p-3 text-[12px]">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold">{s.name}</p>
                    <p className="text-[color:var(--text-muted)]">
                      {KIND_LABEL[s.kind]} · {s.objective}
                      {s.kind === 'uptime' ? ` · ${checkName(s.checkId)}` : ''}
                    </p>
                  </div>
                  <span className={s.met === false ? 'font-semibold text-rose-400' : s.met ? 'font-semibold text-emerald-400' : 'text-[color:var(--text-muted)]'}>
                    {s.met === false ? 'Missed' : s.met ? 'Met' : 'No data'}
                  </span>
                </div>
                <div className="mt-2 flex items-baseline gap-3">
                  <span className="text-xl font-semibold">{pct(s.value)}</span>
                  <span className="text-[color:var(--text-muted)]">target {s.target}%</span>
                </div>
                <div className="mt-2 space-y-1">
                  <div className="flex justify-between text-[11px] text-[color:var(--text-muted)]">
                    <span>Error budget left</span>
                    <span className={s.budgetLeftPercent < 0 ? 'text-rose-400' : ''}>{s.budgetLeftPercent < 0 ? `overspent by ${Math.abs(s.budgetLeftPercent)}%` : `${s.budgetLeftPercent}%`}</span>
                  </div>
                  <BudgetBar left={s.budgetLeftPercent} />
                  {s.kind === 'uptime' && s.allowedDowntimeMinutes != null && (
                    <p className="text-[11px] text-[color:var(--text-muted)]">
                      {s.downMinutes ?? 0} of {s.allowedDowntimeMinutes} minutes of downtime used this month
                    </p>
                  )}
                  <p className="text-[11px] text-[color:var(--text-muted)]">
                    {s.bad} bad of {s.total} {s.kind === 'uptime' ? 'checks' : 'requests'}
                  </p>
                </div>
                {s.daily.length > 1 && (
                  <div className="mt-2">
                    <MiniLineChart height={50} max={100} labels={s.daily.map((d) => d.day.slice(5))} lines={[{ label: 'Daily', color: '#34d399', values: s.daily.map((d) => d.value) }]} />
                  </div>
                )}
                {canManage && (
                  <div className="mt-2 flex gap-3">
                    <button
                      type="button"
                      className="text-cyan-300"
                      onClick={() => setForm({ _id: s._id, name: s.name, kind: s.kind, target: String(s.target), thresholdMs: String(s.thresholdMs ?? 2000), checkId: s.checkId ?? '' })}
                    >
                      Edit
                    </button>
                    <button type="button" className="text-rose-400" onClick={() => void remove(s)}>
                      Delete
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      <SectionCard title="Uptime by month" description="Daily totals are kept long term, so these figures stay after the raw checks expire.">
        {months.length === 0 ? (
          <p className="text-[12px] text-[color:var(--text-muted)]">No uptime history yet.</p>
        ) : (
          <table className="w-full text-left text-[12px]">
            <thead>
              <tr className="text-[color:var(--text-muted)]">
                <th className="py-1">Month</th>
                <th className="py-1">Uptime</th>
                <th className="py-1">Downtime</th>
              </tr>
            </thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.month} className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-1">{m.month}</td>
                  <td className="py-1">{pct(m.uptimePercent)}</td>
                  <td className="py-1">{m.downMinutes} min</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {history && history.uptimePercent != null && (
          <p className="mt-2 text-[11px] text-[color:var(--text-muted)]">
            Last 12 months: {pct(history.uptimePercent)} uptime, {history.downMinutes} minutes down.
          </p>
        )}
      </SectionCard>
    </div>
  );
}
