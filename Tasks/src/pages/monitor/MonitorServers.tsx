import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorServer, type MonitorServerSeries } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { ModuleHeader, StatusPill } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import MiniLineChart from '../../components/monitor/MiniLineChart';
import { useLoad } from '../../lib/useLoad';

function gb(bytes?: number) {
  return bytes ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : '';
}

function ServerChart({ projectId, server, token }: { projectId: string; server: MonitorServer; token: string }) {
  const [range, setRange] = useState<'24h' | '7d'>('24h');
  const [series, setSeries] = useState<MonitorServerSeries | null>(null);
  useEffect(() => {
    monitorApi.serverMetrics(projectId, server._id, range, token).then((r) => setSeries(r.success && r.data ? r.data : null));
  }, [projectId, server._id, range, token]);
  const labels = (series?.points ?? []).map((p) => new Date(p.at).toLocaleString([], range === '24h' ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit' }));
  return (
    <div className="space-y-2">
      <div className="flex gap-2 text-[12px]">
        {(['24h', '7d'] as const).map((r) => (
          <button key={r} type="button" className={r === range ? 'font-semibold text-cyan-300' : 'text-[color:var(--text-muted)]'} onClick={() => setRange(r)}>
            {r === '24h' ? 'Last day' : 'Last week'}
          </button>
        ))}
      </div>
      <MiniLineChart
        labels={labels}
        lines={[
          { label: 'CPU', color: '#22d3ee', values: (series?.points ?? []).map((p) => p.cpu) },
          { label: 'Memory', color: '#a78bfa', values: (series?.points ?? []).map((p) => p.memory) },
          { label: 'Disk', color: '#f59e0b', values: (series?.points ?? []).map((p) => p.disk) },
        ]}
      />
    </div>
  );
}

/** Servers that send metrics with the monitor agent (AUT-424). */
export default function MonitorServers() {
  const { token, user } = useAuth();
  const { projectId, project } = useMonitorWorkspace();
  const canManage = canAny(user, 'taskflow.monitor.app.manage');
  const [servers, setServers] = useState<MonitorServer[]>([]);
  const { reload } = useLoad(token && projectId ? `${token}|${projectId}|servers` : null, async (active) => {
    const r = await monitorApi.servers(projectId, token!);
    if (active() && r.success && r.data) setServers(r.data);
  });
  useEffect(() => {
    const t = window.setInterval(reload, 30000);
    return () => window.clearInterval(t);
  }, [reload]);

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader
        eyebrow={project?.key ?? 'Monitor'}
        title="Servers"
        subtitle="CPU, memory, disk and load from the monitor agent, every minute. Kept for 14 days."
        accent="#22d3ee"
      />
      {servers.length === 0 && (
        <SectionCard title="No servers yet" description="Run the monitor agent on a server with an app key from Setup.">
          <pre className="overflow-x-auto rounded-lg bg-[color:var(--bg-page)] p-3 text-[12px]">
            MONITOR_URL={window.location.origin} MONITOR_KEY=mntr_… node deploy/monitor-agent/monitor-agent.js
          </pre>
        </SectionCard>
      )}
      {token &&
        servers.map((s) => {
          const m = s.lastMetrics ?? {};
          return (
            <SectionCard
              key={s._id}
              title={s.host}
              description={[s.os, s.cpus ? `${s.cpus} CPUs` : '', s.lastSeenAt ? `last report ${new Date(s.lastSeenAt).toLocaleString()}` : ''].filter(Boolean).join(' · ')}
            >
              <div className="mb-3 flex flex-wrap items-center gap-3 text-[12px]">
                <StatusPill label={s.silentSince ? 'Not reporting' : 'Reporting'} tone={s.silentSince ? 'red' : 'green'} />
                {m.cpuPercent !== undefined && <span>CPU {m.cpuPercent}%</span>}
                {m.memPercent !== undefined && <span>Memory {m.memPercent}%</span>}
                {m.load1 !== undefined && <span>Load {Number(m.load1).toFixed(2)}</span>}
                {(m.disks ?? []).map((d) => (
                  <span key={d.mount} className={(d.percent ?? 0) >= 90 ? 'text-rose-400' : ''}>
                    Disk {d.mount} {d.percent ?? '?'}% {d.totalBytes ? `of ${gb(d.totalBytes)}` : ''}
                  </span>
                ))}
                {canManage && (
                  <button type="button" className="ml-auto text-rose-400" onClick={() => monitorApi.deleteServer(projectId, s._id, token).then(reload)}>
                    Remove
                  </button>
                )}
              </div>
              <ServerChart projectId={projectId} server={s} token={token} />
            </SectionCard>
          );
        })}
    </div>
  );
}
