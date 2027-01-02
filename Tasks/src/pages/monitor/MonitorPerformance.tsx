import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { monitorApi, type MonitorEndpointStat, type MonitorTransactionDetail } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import { useLoad } from '../../lib/useLoad';

const OP_LABEL: Record<string, string> = { db: 'Database', http: 'Outgoing calls', custom: 'Custom', app: 'App code' };
const OP_COLOR: Record<string, string> = { db: '#22d3ee', http: '#f59e0b', custom: '#a78bfa', app: '#64748b' };

type TxRow = { _id: string; name: string; durationMs: number; status?: string; timestamp?: string; topOp?: string; slowestSpan?: { description: string; durationMs: number } };

function Waterfall({ tx }: { tx: MonitorTransactionDetail }) {
  const spans = [...(tx.spans ?? [])].sort((a, b) => a.startMs - b.startMs);
  const total = Math.max(tx.durationMs, ...spans.map((s) => s.startMs + s.durationMs), 1);
  return (
    <div className="space-y-2">
      <p className="text-[12px] text-[color:var(--text-muted)]">
        {tx.name} · {tx.durationMs} ms · {tx.status ?? ''} · {new Date(tx.timestamp).toLocaleString()}
        {tx.droppedSpans ? ` · ${tx.droppedSpans} more spans not recorded` : ''}
      </p>
      {tx.summary && (
        <div className="flex flex-wrap gap-3 text-[12px]">
          {Object.entries(tx.summary.byOp).map(([op, ms]) => (
            <span key={op} className="flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: OP_COLOR[op] ?? '#94a3b8' }} />
              {OP_LABEL[op] ?? op} {ms} ms
            </span>
          ))}
          {tx.summary.slowest && <span className="text-amber-400">Slowest: {tx.summary.slowest.description} ({tx.summary.slowest.durationMs} ms)</span>}
        </div>
      )}
      {spans.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">This transaction has no spans. Apps send them with the Monitor SDK.</p>
      ) : (
        <ul className="space-y-1">
          {spans.map((s, i) => (
            <li key={i} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-2 text-[11px]">
              <span className="truncate font-mono" title={s.description}>
                {s.description}
              </span>
              <span className="relative h-3 rounded bg-[color:var(--bg-page)]">
                <span
                  className="absolute top-0 h-3 rounded"
                  style={{ left: `${(s.startMs / total) * 100}%`, width: `${Math.max(0.5, (s.durationMs / total) * 100)}%`, background: s.status === 'error' ? '#f43f5e' : OP_COLOR[s.op] }}
                  title={`${s.durationMs} ms at +${s.startMs} ms`}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Performance (AUT-425): p50 and p95 per endpoint, and where each slow request spends its time. */
export default function MonitorPerformance() {
  const { token } = useAuth();
  const { projectId, project, qparams } = useMonitorWorkspace();
  const [stats, setStats] = useState<MonitorEndpointStat[]>([]);
  const [rows, setRows] = useState<TxRow[]>([]);
  const [open, setOpen] = useState<MonitorTransactionDetail | null>(null);
  const [endpoint, setEndpoint] = useState('');

  useLoad(token && projectId ? `${token}|${projectId}|perf|${JSON.stringify(qparams)}` : null, async (active) => {
    const [s, t] = await Promise.all([
      monitorApi.transactionSummary(projectId, token!, { appId: qparams.appId, environmentId: qparams.environmentId, from: qparams.from }),
      monitorApi.transactions(projectId, token!, { ...qparams, limit: '200' }),
    ]);
    if (!active()) return;
    if (s.success && s.data) setStats(s.data);
    if (t.success && Array.isArray(t.data)) setRows(t.data as TxRow[]);
  });

  const shown = endpoint ? rows.filter((r) => r.name === endpoint) : rows;
  const openTx = (id: string) =>
    monitorApi.transaction(projectId, id, token!).then((r) => {
      if (r.success && r.data) setOpen(r.data);
    });

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader eyebrow={project?.key ?? 'Monitor'} title="Performance" subtitle="Slow requests by endpoint, and where their time goes: database, outgoing calls or app code." accent="#22d3ee" />
      <SectionCard title="Endpoints" description="Last day unless a start time is set. Sorted by p95.">
        {stats.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-[color:var(--text-muted)]">No transactions yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-[12px]">
              <thead className="text-[11px] uppercase text-[color:var(--text-muted)]">
                <tr>
                  <th className="px-2 py-2">Endpoint</th>
                  <th className="px-2 py-2">Count</th>
                  <th className="px-2 py-2">p50</th>
                  <th className="px-2 py-2">p95</th>
                  <th className="px-2 py-2">Errors</th>
                  <th className="px-2 py-2">Most time in</th>
                </tr>
              </thead>
              <tbody>
                {stats.map((s) => (
                  <tr key={s.name} className={`cursor-pointer border-t border-[color:var(--border-subtle)] ${endpoint === s.name ? 'bg-cyan-400/10' : ''}`} onClick={() => setEndpoint(endpoint === s.name ? '' : s.name)}>
                    <td className="max-w-xs truncate px-2 py-2 font-mono">{s.name}</td>
                    <td className="px-2 py-2">{s.count}</td>
                    <td className="px-2 py-2">{s.p50} ms</td>
                    <td className="px-2 py-2">{s.p95} ms</td>
                    <td className="px-2 py-2">{s.errors || ''}</td>
                    <td className="px-2 py-2">{s.topOp ? `${OP_LABEL[s.topOp] ?? s.topOp}${s.topOpShare !== null ? ` (${s.topOpShare}%)` : ''}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
      {open && (
        <SectionCard title="Transaction" description="Spans on a timeline. Database, outgoing calls and custom blocks in color.">
          <Waterfall tx={open} />
          <button type="button" className="mt-3 text-[12px] text-cyan-300" onClick={() => setOpen(null)}>
            Close
          </button>
        </SectionCard>
      )}
      <SectionCard title={endpoint ? `Recent: ${endpoint}` : 'Recent slow requests'} description="Open one to see its spans.">
        <ul className="space-y-1">
          {shown.slice(0, 100).map((r) => (
            <li key={r._id}>
              <button type="button" className="flex w-full flex-wrap justify-between gap-2 rounded px-2 py-1 text-left text-[12px] hover:bg-[color:var(--bg-page)]" onClick={() => openTx(r._id)}>
                <span className="font-mono">{r.name}</span>
                <span className="text-[color:var(--text-muted)]">
                  {r.durationMs} ms · {r.status ?? ''} {r.topOp ? `· ${OP_LABEL[r.topOp] ?? r.topOp}` : ''} · {r.timestamp ? new Date(r.timestamp).toLocaleString() : ''}
                </span>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="text-[12px] text-[color:var(--text-muted)]">Nothing here yet.</li>}
        </ul>
      </SectionCard>
    </div>
  );
}
