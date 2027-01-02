import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorMaintenanceWindow } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { monitorInputClass } from './MonitorWorkspace';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import { useLoad } from '../../lib/useLoad';

type Check = { _id: string; name: string };
type Lists = { active: MonitorMaintenanceWindow[]; scheduled: MonitorMaintenanceWindow[]; ended: MonitorMaintenanceWindow[] };
type Form = {
  _id?: string;
  reason: string;
  startsAt: string;
  endsAt: string;
  repeat: 'none' | 'daily' | 'weekly';
  repeatUntil: string;
  environmentId: string;
  appId: string;
  checkId: string;
  showOnStatusPage: boolean;
};

/** A Date as the value of a datetime-local input, in the viewer's time. */
function localInput(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const blank = (): Form => {
  const start = new Date(Date.now() + 60 * 60_000);
  start.setMinutes(0, 0, 0);
  return { reason: '', startsAt: localInput(start), endsAt: localInput(new Date(start.getTime() + 60 * 60_000)), repeat: 'none', repeatUntil: '', environmentId: '', appId: '', checkId: '', showOnStatusPage: true };
};

const when = (a: string, b: string) => `${new Date(a).toLocaleString()} to ${new Date(b).toLocaleString()}`;
const REPEAT_LABEL = { none: 'Once', daily: 'Every day', weekly: 'Every week' } as const;
const QUICK = [15, 30, 60];

/** Maintenance windows (AUT-433): hold alerts and leave uptime failures out of SLOs during planned deploys and downtime. */
export default function MonitorMaintenance() {
  const { token, user } = useAuth();
  const { projectId, project, envs, apps } = useMonitorWorkspace();
  const canManage = canAny(user, 'taskflow.monitor.alert.manage');
  const [lists, setLists] = useState<Lists>({ active: [], scheduled: [], ended: [] });
  const [checks, setChecks] = useState<Check[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [msg, setMsg] = useState('');

  const { reload } = useLoad(token && projectId ? `${token}|${projectId}|maintenance` : null, async (active) => {
    const [r, c] = await Promise.all([monitorApi.maintenance(projectId, token!), monitorApi.uptime(projectId, token!)]);
    if (!active()) return;
    if (r.success && r.data) setLists(r.data);
    if (c.success && Array.isArray(c.data)) setChecks(c.data as Check[]);
  });

  const scopeLabel = (w: MonitorMaintenanceWindow) => {
    const parts = [
      w.environmentId && `Environment ${envs.find((e) => e._id === w.environmentId)?.name ?? ''}`.trim(),
      w.appId && `App ${apps.find((a) => a._id === w.appId)?.name ?? ''}`.trim(),
      w.checkId && `Check ${checks.find((c) => c._id === w.checkId)?.name ?? ''}`.trim(),
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : 'Whole project';
  };

  const done = (ok: boolean, message: string | undefined, good: string) => {
    setMsg(ok ? good : message || 'Something went wrong');
    if (ok) reload();
  };

  const openNow = async (minutes: number) => {
    if (!token) return;
    const reason = window.prompt(`Open a ${minutes}-minute maintenance window now. What is it for?`, 'Deploy');
    if (!reason?.trim()) return;
    const r = await monitorApi.createMaintenance(projectId, { reason: reason.trim(), minutes, showOnStatusPage: false }, token);
    done(r.success, r.message, `Alerts are held for ${minutes} minutes`);
  };

  const save = async () => {
    if (!form || !token) return;
    const body: Record<string, unknown> = {
      reason: form.reason.trim(),
      startsAt: new Date(form.startsAt).toISOString(),
      endsAt: new Date(form.endsAt).toISOString(),
      repeat: form.repeat,
      showOnStatusPage: form.showOnStatusPage,
    };
    if (form.repeat !== 'none' && form.repeatUntil) body.repeatUntil = new Date(form.repeatUntil).toISOString();
    if (form.environmentId) body.environmentId = form.environmentId;
    if (form.appId) body.appId = form.appId;
    if (form.checkId) body.checkId = form.checkId;
    const r = form._id ? await monitorApi.updateMaintenance(projectId, form._id, body, token) : await monitorApi.createMaintenance(projectId, body, token);
    done(r.success, r.message, 'Saved');
    if (r.success) setForm(null);
  };

  const edit = (w: MonitorMaintenanceWindow) =>
    setForm({
      _id: w._id,
      reason: w.reason,
      startsAt: localInput(new Date(w.startsAt)),
      endsAt: localInput(new Date(w.endsAt)),
      repeat: w.repeat,
      repeatUntil: w.repeatUntil ? localInput(new Date(w.repeatUntil)) : '',
      environmentId: w.environmentId ?? '',
      appId: w.appId ?? '',
      checkId: w.checkId ?? '',
      showOnStatusPage: w.showOnStatusPage,
    });

  const row = (w: MonitorMaintenanceWindow) => {
    const occ = w.current ?? w.next;
    return (
      <li key={w._id} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-[12px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-[color:var(--text-primary)]">{w.reason}</span>
          {canManage && token && (
            <span className="flex gap-3">
              {w.state === 'active' && (
                <button type="button" className="text-amber-300" onClick={() => monitorApi.endMaintenance(projectId, w._id, token).then((r) => done(r.success, r.message, 'Ended'))}>
                  End now
                </button>
              )}
              {w.source === 'ui' && w.state !== 'ended' && (
                <button type="button" className="text-cyan-300" onClick={() => edit(w)}>
                  Edit
                </button>
              )}
              <button
                type="button"
                className="text-rose-400"
                aria-label={`Delete maintenance window ${w.reason}`}
                onClick={() => window.confirm(`Delete the window "${w.reason}"?`) && monitorApi.deleteMaintenance(projectId, w._id, token).then((r) => done(r.success, r.message, 'Deleted'))}
              >
                Delete
              </button>
            </span>
          )}
        </div>
        <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
          {occ ? when(occ.start, occ.end) : when(w.startsAt, w.endsAt)} · {REPEAT_LABEL[w.repeat]} · {scopeLabel(w)}
          {w.source === 'api' ? ' · opened by a deploy script' : ''}
          {w.showOnStatusPage ? ' · on status pages' : ''}
          {w.heldAlerts ? ` · ${w.heldAlerts} alert${w.heldAlerts === 1 ? '' : 's'} held` : ''}
        </p>
      </li>
    );
  };

  const list = (items: MonitorMaintenanceWindow[], empty: string) =>
    items.length ? <ul className="space-y-2">{items.map(row)}</ul> : <p className="py-3 text-[12px] text-[color:var(--text-muted)]">{empty}</p>;

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader
        eyebrow={project?.key ?? 'Monitor'}
        title="Maintenance"
        subtitle="While a window is open, alerts and on-call pages are held and uptime failures don't count against uptime or SLOs. When it ends, anything still failing alerts as normal."
        accent="#f59e0b"
      />
      {canManage && token && (
        <SectionCard title="Plan a window" description="For the whole project, or one environment, app or uptime check. It can repeat every day or week.">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-[12px]">
            <span className="text-[color:var(--text-muted)]">Start now for</span>
            {QUICK.map((m) => (
              <button key={m} type="button" className="btn-secondary" onClick={() => openNow(m)}>
                {m} min
              </button>
            ))}
            <button type="button" className="btn-primary btn-primary-sm" onClick={() => setForm(blank())}>
              Plan a window
            </button>
          </div>
          {form && (
            <form
              className="grid gap-3 text-[12px] sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <label className="sm:col-span-2 flex flex-col gap-1">
                What it is for
                <input className={monitorInputClass} required maxLength={300} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Database upgrade" />
              </label>
              <label className="flex flex-col gap-1">
                Starts
                <input type="datetime-local" className={monitorInputClass} required value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1">
                Ends
                <input type="datetime-local" className={monitorInputClass} required value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1">
                Repeats
                <select className={monitorInputClass} value={form.repeat} onChange={(e) => setForm({ ...form, repeat: e.target.value as Form['repeat'] })}>
                  {(['none', 'daily', 'weekly'] as const).map((r) => (
                    <option key={r} value={r}>
                      {REPEAT_LABEL[r]}
                    </option>
                  ))}
                </select>
              </label>
              {form.repeat !== 'none' && (
                <label className="flex flex-col gap-1">
                  Repeat until (optional)
                  <input type="datetime-local" className={monitorInputClass} value={form.repeatUntil} onChange={(e) => setForm({ ...form, repeatUntil: e.target.value })} />
                </label>
              )}
              <label className="flex flex-col gap-1">
                Environment
                <select className={monitorInputClass} value={form.environmentId} onChange={(e) => setForm({ ...form, environmentId: e.target.value })}>
                  <option value="">All environments</option>
                  {envs.map((e) => (
                    <option key={e._id} value={e._id}>
                      {e.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                App
                <select className={monitorInputClass} value={form.appId} onChange={(e) => setForm({ ...form, appId: e.target.value })}>
                  <option value="">All apps</option>
                  {apps.map((a) => (
                    <option key={a._id} value={a._id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                Uptime check
                <select className={monitorInputClass} value={form.checkId} onChange={(e) => setForm({ ...form, checkId: e.target.value })}>
                  <option value="">All checks</option>
                  {checks.map((c) => (
                    <option key={c._id} value={c._id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2 sm:col-span-2">
                <input type="checkbox" checked={form.showOnStatusPage} onChange={(e) => setForm({ ...form, showOnStatusPage: e.target.checked })} />
                Show as planned maintenance on status pages with these checks
              </label>
              <div className="flex gap-2 sm:col-span-2">
                <button type="submit" className="btn-primary btn-primary-sm">
                  Save
                </button>
                <button type="button" className="btn-secondary" onClick={() => setForm(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {msg && <p className="mt-2 text-[12px] text-[color:var(--text-muted)]">{msg}</p>}
        </SectionCard>
      )}
      <SectionCard title="Open now">{list(lists.active, 'No window is open.')}</SectionCard>
      <SectionCard title="Coming up">{list(lists.scheduled, 'Nothing planned.')}</SectionCard>
      <SectionCard
        title="From a deploy script"
        description="Use the app's Monitor key. The window covers the app's environment unless scope is app or project, and stays off status pages unless showOnStatusPage is true."
      >
        <pre className="overflow-x-auto rounded-lg bg-black/30 p-3 text-[11px]">{`curl -X POST "$AUTRIUM_URL/api/monitor/ingest/maintenance" \\
  -H "x-monitor-key: $MONITOR_KEY" -H "content-type: application/json" \\
  -d '{"minutes": 15, "reason": "Deploy", "scope": "environment"}'

# when the deploy is done
curl -X POST "$AUTRIUM_URL/api/monitor/ingest/maintenance" \\
  -H "x-monitor-key: $MONITOR_KEY" -H "content-type: application/json" \\
  -d '{"action": "end"}'`}</pre>
      </SectionCard>
      <SectionCard title="Past windows">{list(lists.ended, 'None yet.')}</SectionCard>
    </div>
  );
}
