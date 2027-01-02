import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorDeploy } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { monitorInputClass } from './MonitorWorkspace';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import MiniLineChart from '../../components/monitor/MiniLineChart';
import { useLoad } from '../../lib/useLoad';

type Timeline = Awaited<ReturnType<typeof monitorApi.deployTimeline>>['data'];
type Detail = Awaited<ReturnType<typeof monitorApi.deploy>>['data'];

function short(sha: string) {
  return sha.slice(0, 7);
}

/** Deploys (AUT-428): each push or CI deploy with its commit, the errors that started after it, and charts with deploys marked. */
export default function MonitorDeploys() {
  const { token, user } = useAuth();
  const { projectId, project } = useMonitorWorkspace();
  const canManage = canAny(user, 'taskflow.monitor.project.manage');
  const [range, setRange] = useState<'24h' | '7d'>('24h');
  const [rows, setRows] = useState<MonitorDeploy[]>([]);
  const [branches, setBranches] = useState('');
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [open, setOpen] = useState<Detail | null>(null);
  const [msg, setMsg] = useState('');

  const { reload } = useLoad(token && projectId ? `${token}|${projectId}|deploys` : null, async (active) => {
    const r = await monitorApi.deploys(projectId, token!);
    if (active() && r.success && r.data) {
      setRows(r.data.deploys);
      setBranches(r.data.deployBranches.join(', '));
    }
  });
  useEffect(() => {
    if (!token || !projectId) return;
    monitorApi.deployTimeline(projectId, range, token).then((r) => setTimeline(r.success && r.data ? r.data : null));
  }, [token, projectId, range, rows]);

  const labels = (timeline?.points ?? []).map((p) => new Date(p.at).toLocaleString([], range === '24h' ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit' }));
  const markers = (timeline?.deploys ?? []).map((d) => ({ index: d.index, label: `${short(d.sha)} ${d.branch ?? ''} ${d.author ?? ''}`.trim() }));

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader eyebrow={project?.key ?? 'Monitor'} title="Deploys" subtitle="Each deploy with its commit, the errors that started after it, and the charts with deploys marked." accent="#a78bfa" />
      <SectionCard title="Errors and response time" description="Purple lines are deploys.">
        <div className="mb-2 flex gap-2 text-[12px]">
          {(['24h', '7d'] as const).map((r) => (
            <button key={r} type="button" className={r === range ? 'font-semibold text-cyan-300' : 'text-[color:var(--text-muted)]'} onClick={() => setRange(r)}>
              {r === '24h' ? 'Last day' : 'Last week'}
            </button>
          ))}
        </div>
        <MiniLineChart labels={labels} max={1} unit="" markers={markers} lines={[{ label: 'Errors', color: '#f43f5e', values: (timeline?.points ?? []).map((p) => p.errors) }]} />
        <div className="mt-4">
          <MiniLineChart
            labels={labels}
            max={1}
            unit=" ms"
            markers={markers}
            lines={[{ label: 'Average transaction time', color: '#22d3ee', values: (timeline?.points ?? []).map((p) => p.avgDurationMs) }]}
          />
        </div>
      </SectionCard>
      <SectionCard
        title="Recent deploys"
        description="CI posts to /api/monitor/ingest/deploys with an app key; the GitHub webhook records pushes to the deploy branches and successful deployments."
      >
        {canManage && token && (
          <form
            className="mb-4 flex flex-wrap items-center gap-2 text-[12px]"
            onSubmit={(e) => {
              e.preventDefault();
              monitorApi.setDeployBranches(projectId, branches.split(',').map((b) => b.trim()).filter(Boolean), token).then((r) => {
                setMsg(r.success ? 'Saved' : r.message || 'Save failed');
                reload();
              });
            }}
          >
            <span className="text-[color:var(--text-muted)]">GitHub deploy branches</span>
            <input className={`${monitorInputClass} w-72`} placeholder="Default branch" value={branches} onChange={(e) => setBranches(e.target.value)} aria-label="GitHub deploy branches" />
            <button type="submit" className="btn-primary btn-primary-sm">
              Save
            </button>
            {msg && <span className="text-[color:var(--text-muted)]">{msg}</span>}
          </form>
        )}
        {rows.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-[color:var(--text-muted)]">No deploys recorded yet.</p>
        ) : (
          <ul className="space-y-2">
            {rows.map((d) => (
              <li key={d._id} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-[12px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {d.commitUrl ? (
                      <a href={d.commitUrl} target="_blank" rel="noreferrer" className="font-mono text-cyan-300">
                        {short(d.sha)}
                      </a>
                    ) : (
                      <span className="font-mono">{short(d.sha)}</span>
                    )}{' '}
                    {d.branch && <span className="text-[color:var(--text-muted)]">{d.branch}</span>} {d.message}
                  </span>
                  <button
                    type="button"
                    className="text-cyan-300"
                    onClick={() =>
                      token &&
                      monitorApi.deploy(projectId, d._id, token).then((r) => {
                        if (r.success && r.data) setOpen(r.data);
                      })
                    }
                  >
                    New errors
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                  {new Date(d.deployedAt).toLocaleString()} · {d.author ?? 'unknown'} · {d.environment} ·{' '}
                  <span className={d.newErrors ? 'text-rose-400' : ''}>{d.newErrors ?? 0} new error groups</span> · errors {d.errorsHourBefore ?? 0} in the hour before,{' '}
                  {d.errorsPerHourAfter ?? 0} an hour after
                </p>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      {open && (
        <SectionCard title={`Errors new since ${short(open.deploy.sha)}`} description={open.nextDeployAt ? `Until the next deploy at ${new Date(open.nextDeployAt).toLocaleString()}` : 'Up to now'}>
          {open.newGroups.length === 0 ? (
            <p className="text-[12px] text-[color:var(--text-muted)]">No new error groups.</p>
          ) : (
            <ul className="space-y-1 text-[12px]">
              {open.newGroups.map((g) => (
                <li key={g._id}>
                  <a className="text-cyan-300" href={`/monitor/${projectId}/errors?group=${g._id}`}>
                    {g.message}
                  </a>{' '}
                  <span className="text-[color:var(--text-muted)]">
                    {g.count}× · {g.status}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="mt-3 text-[12px] text-cyan-300" onClick={() => setOpen(null)}>
            Close
          </button>
        </SectionCard>
      )}
    </div>
  );
}
