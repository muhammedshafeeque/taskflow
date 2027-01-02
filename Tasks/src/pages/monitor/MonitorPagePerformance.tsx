import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { monitorApi, type MonitorPagePerformance as Data, type MonitorRumVital } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { monitorInputClass } from './MonitorWorkspace';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import { useLoad } from '../../lib/useLoad';

const COLUMNS: Array<{ id: MonitorRumVital; label: string; unit: string }> = [
  { id: 'load', label: 'Load', unit: 'ms' },
  { id: 'lcp', label: 'LCP', unit: 'ms' },
  { id: 'inp', label: 'INP', unit: 'ms' },
  { id: 'cls', label: 'CLS', unit: '' },
  { id: 'ttfb', label: 'TTFB', unit: 'ms' },
  { id: 'fcp', label: 'FCP', unit: 'ms' },
];

function Cell({ v, unit, limits }: { v?: { p75: number; good: number; needsImprovement: number; poor: number; count: number }; unit: string; limits: [number, number] }) {
  if (!v) return <td className="px-2 py-2 text-[color:var(--text-muted)]">—</td>;
  const tone = v.p75 <= limits[0] ? 'text-emerald-400' : v.p75 <= limits[1] ? 'text-amber-400' : 'text-rose-400';
  return (
    <td className="px-2 py-2" title={`${v.count} samples · good ${v.good}% · needs improvement ${v.needsImprovement}% · poor ${v.poor}%`}>
      <span className={`font-medium ${tone}`}>
        {unit ? Math.round(v.p75) : v.p75}
        {unit ? ` ${unit}` : ''}
      </span>
      <span className="mt-0.5 flex h-1.5 w-20 overflow-hidden rounded bg-[color:var(--bg-page)]">
        <span className="bg-emerald-500" style={{ width: `${v.good}%` }} />
        <span className="bg-amber-500" style={{ width: `${v.needsImprovement}%` }} />
        <span className="bg-rose-500" style={{ width: `${v.poor}%` }} />
      </span>
    </td>
  );
}

/** Real user monitoring (AUT-429): pages by p75 load time and vitals, by device, browser and release. */
export default function MonitorPagePerformance() {
  const { token } = useAuth();
  const { projectId, project, qparams } = useMonitorWorkspace();
  const [data, setData] = useState<Data | null>(null);
  const [f, setF] = useState({ device: '', browser: '', release: '' });

  useLoad(token && projectId ? `${token}|${projectId}|pages|${JSON.stringify(f)}|${qparams.appId ?? ''}` : null, async (active) => {
    const r = await monitorApi.pagePerformance(projectId, token!, { device: f.device || undefined, browser: f.browser || undefined, release: f.release || undefined, appId: qparams.appId });
    if (active() && r.success && r.data) setData(r.data);
  });

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader
        eyebrow={project?.key ?? 'Monitor'}
        title="Page performance"
        subtitle="Real users over the last 7 days: each page's 75th percentile, and the share rated good, needs improvement and poor."
        accent="#22d3ee"
      />
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 sm:grid-cols-3">
        {(
          [
            ['Device', 'device', data?.filters.devices ?? []],
            ['Browser', 'browser', data?.filters.browsers ?? []],
            ['Release', 'release', data?.filters.releases ?? []],
          ] as const
        ).map(([label, key, options]) => (
          <label key={key} className="block">
            <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">{label}</span>
            <select className={monitorInputClass} value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })}>
              <option value="">All</option>
              {options.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <SectionCard title="Pages" description="Sorted by p75 load time. Hover a number for its sample count and shares.">
        {!data || data.pages.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-[color:var(--text-muted)]">No page data yet. Web apps send it with the Monitor browser script.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-[12px]">
              <thead className="text-[11px] uppercase text-[color:var(--text-muted)]">
                <tr>
                  <th className="px-2 py-2">Page</th>
                  <th className="px-2 py-2">Samples</th>
                  {COLUMNS.map((c) => (
                    <th key={c.id} className="px-2 py-2">
                      {c.label} p75
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.pages.map((p) => (
                  <tr key={p.page} className="border-t border-[color:var(--border-subtle)]">
                    <td className="max-w-xs truncate px-2 py-2 font-mono">{p.page}</td>
                    <td className="px-2 py-2">{p.samples}</td>
                    {COLUMNS.map((c) => (
                      <Cell key={c.id} v={p.vitals[c.id]} unit={c.unit} limits={data.thresholds[c.id]} />
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}
