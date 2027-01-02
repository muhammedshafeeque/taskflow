import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { monitorApi, type MonitorMobileHealth } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import { useLoad } from '../../lib/useLoad';

const RANGES = [
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: '90d', label: 'Last 90 days' },
] as const;

const pct = (v: number | null) => (v == null ? 'No sessions' : `${v}%`);
const tone = (v: number | null) => (v == null ? '' : v >= 99.5 ? 'text-emerald-400' : v >= 98 ? 'text-amber-300' : 'text-rose-400');

function Breakdown({ title, rows }: { title: string; rows: Array<{ label: string; count: number }> }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <SectionCard title={title}>
      {rows.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">No crashes in this range.</p>
      ) : (
        <ul className="space-y-1 text-[12px]">
          {rows.map((r) => (
            <li key={r.label} className="flex items-center gap-2">
              <span className="w-32 truncate">{r.label}</span>
              <span className="h-2 rounded bg-rose-500/70" style={{ width: `${(r.count / max) * 60}%` }} />
              <span className="text-[color:var(--text-muted)]">{r.count}</span>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

/** Mobile crashes (AUT-432): crash-free sessions and users per release, and top crashes by device and OS. */
export default function MonitorMobile() {
  const { token } = useAuth();
  const { projectId, project } = useMonitorWorkspace();
  const [range, setRange] = useState<(typeof RANGES)[number]['value']>('30d');
  const [data, setData] = useState<MonitorMobileHealth | null>(null);

  useLoad(token && projectId ? `${token}|${projectId}|mobile|${range}` : null, async (active) => {
    const r = await monitorApi.mobileHealth(projectId, token!, { range });
    if (active()) setData(r.success && r.data ? r.data : null);
  });

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader eyebrow={project?.key ?? 'Monitor'} title="Mobile crashes" subtitle="Crash-free sessions and users per release, with the top crashes by device and OS." accent="#f472b6" />
      <div className="flex gap-3 text-[12px]">
        {RANGES.map((r) => (
          <button key={r.value} type="button" className={r.value === range ? 'font-semibold text-cyan-300' : 'text-[color:var(--text-muted)]'} onClick={() => setRange(r.value)}>
            {r.label}
          </button>
        ))}
      </div>
      {data && data.sessions === 0 && data.topCrashes.length === 0 ? (
        <SectionCard title="No mobile data yet">
          <p className="text-[13px] text-[color:var(--text-muted)]">
            Add the React Native SDK from deploy/monitor-react-native to the app, with a key from a mobile app in Setup. Sessions and crashes show here once the app sends them.
          </p>
        </SectionCard>
      ) : (
        data && (
          <>
            <div className="grid gap-3 sm:grid-cols-4">
              <SectionCard title="Crash-free sessions">
                <p className={`text-2xl font-semibold ${tone(data.crashFreeSessions)}`}>{pct(data.crashFreeSessions)}</p>
                <p className="text-[11px] text-[color:var(--text-muted)]">
                  {data.crashedSessions} of {data.sessions} sessions crashed
                </p>
              </SectionCard>
              <SectionCard title="Crash-free users">
                <p className={`text-2xl font-semibold ${tone(data.crashFreeUsers)}`}>{pct(data.crashFreeUsers)}</p>
                <p className="text-[11px] text-[color:var(--text-muted)]">
                  {data.crashedUsers} of {data.users} users had a crash
                </p>
              </SectionCard>
              <Breakdown title="By device" rows={data.byDevice.slice(0, 5)} />
              <Breakdown title="By OS" rows={data.byOs.slice(0, 5)} />
            </div>
            <SectionCard title="Releases" description="A user is the signed-in user when the app sets one, else the install.">
              {data.releases.length === 0 ? (
                <p className="text-[12px] text-[color:var(--text-muted)]">No sessions in this range.</p>
              ) : (
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="text-[color:var(--text-muted)]">
                      <th className="py-1">Release</th>
                      <th className="py-1">Crash-free sessions</th>
                      <th className="py-1">Crash-free users</th>
                      <th className="py-1">Sessions</th>
                      <th className="py-1">Users</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.releases.map((r) => (
                      <tr key={r.release} className="border-t border-[color:var(--border-subtle)]">
                        <td className="py-1 font-mono">{r.release}</td>
                        <td className={`py-1 ${tone(r.crashFreeSessions)}`}>{pct(r.crashFreeSessions)}</td>
                        <td className={`py-1 ${tone(r.crashFreeUsers)}`}>{pct(r.crashFreeUsers)}</td>
                        <td className="py-1">{r.sessions}</td>
                        <td className="py-1">{r.users}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </SectionCard>
            <SectionCard title="Top crashes" description="JS fatal errors, native crashes and ANRs, most frequent first.">
              {data.topCrashes.length === 0 ? (
                <p className="text-[12px] text-[color:var(--text-muted)]">No crashes in this range.</p>
              ) : (
                <ul className="space-y-2">
                  {data.topCrashes.map((c) => (
                    <li key={c.fingerprint} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-[12px]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <span className="mr-2 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] uppercase text-rose-300">{c.kind === 'anr' ? 'ANR' : c.kind === 'crash' ? 'Crash' : 'Fatal'}</span>
                          {c.groupId ? (
                            <a className="text-cyan-300" href={`/monitor/${projectId}/errors?group=${c.groupId}`}>
                              {c.type}: {c.message}
                            </a>
                          ) : (
                            <span>
                              {c.type}: {c.message}
                            </span>
                          )}
                        </span>
                        <span className="text-[color:var(--text-muted)]">
                          {c.count}× · {c.users} users
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                        Devices: {c.devices.map((d) => `${d.label} (${d.count})`).join(', ') || 'unknown'} · OS: {c.osVersions.map((d) => `${d.label} (${d.count})`).join(', ') || 'unknown'}
                        {c.releases.length > 0 && ` · Releases: ${c.releases.join(', ')}`}
                        {c.issueKey && ` · Ticket ${c.issueKey}`}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
          </>
        )
      )}
    </div>
  );
}
