import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Legend, ReferenceLine, Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis } from 'recharts';
import { ResponsiveContainer } from '../components/charts/ResponsiveContainer';
import { useAuth } from '../contexts/useAuth';
import { boardsApi, projectsApi, type Board, type FlowReport, type Project, type ProjectMember } from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { getChartColor } from '../lib/chartTheme';

/** Kanban flow reports (AUT-128): cumulative flow, cycle and lead time, throughput and ageing work in progress. */

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const days = (n: number | null) => (n == null ? '—' : `${n} d`);
const card = 'rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';
const field = 'h-9 px-2.5 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm';
const tooltip = { contentStyle: { backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 8 }, labelStyle: { color: 'var(--text-primary)' } };

export default function FlowReports() {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const [today] = useState(() => Date.now());
  const [from, setFrom] = useState(() => iso(today - 89 * DAY));
  const [to, setTo] = useState(() => iso(today));
  const [board, setBoard] = useState('');
  const [type, setType] = useState('');
  const [label, setLabel] = useState('');
  const [assignee, setAssignee] = useState('');
  const [measure, setMeasure] = useState<'cycleDays' | 'leadDays'>('cycleDays');
  const [project, setProject] = useState<Project | null>(null);
  const [boards, setBoards] = useState<Board[]>([]);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [report, setReport] = useState<FlowReport | null>(null);
  const [error, setError] = useState('');

  useLoad(token && projectId ? `${projectId}|${token}` : null, async (active) => {
    const [p, b, m] = await Promise.all([projectsApi.get(projectId, token!), boardsApi.list(1, 100, projectId, token!), projectsApi.getMembers(projectId, token!)]);
    if (!active()) return;
    if (p.success && p.data) setProject(p.data);
    if (b.success && b.data) setBoards(b.data.data ?? []);
    if (m.success && Array.isArray(m.data)) setMembers(m.data);
  });

  const { loading } = useLoad(token && projectId ? [projectId, from, to, board, type, label, assignee].join('|') : null, async (active) => {
    const res = await projectsApi.getFlowReport(
      projectId,
      { from, to, board: board || undefined, type: type ? [type] : [], label: label ? [label] : [], assignee: assignee ? [assignee] : [] },
      token!
    );
    if (!active()) return;
    if (res.success && res.data) {
      setReport(res.data);
      setError('');
    } else setError((res as { message?: string }).message ?? 'Could not load the flow reports');
  });

  const cfd = useMemo(() => (report?.cumulativeFlow ?? []).map((d) => ({ date: d.date, ...d.counts })), [report]);
  // Stack done at the bottom, as cumulative flow diagrams usually are.
  const stack = useMemo(() => [...(report?.statuses ?? [])].reverse(), [report]);
  const points = useMemo(
    () => (report?.finished ?? []).filter((f) => f[measure] != null).map((f) => ({ x: new Date(`${f.doneAt}T00:00:00Z`).getTime(), y: f[measure] as number, key: f.key, title: f.title })),
    [report, measure]
  );
  const pct = measure === 'cycleDays' ? report?.cycleTime : report?.leadTime;

  return (
    <div className="p-6 lg:p-8 animate-fade-in space-y-5">
      <div>
        <h1 className="text-xl font-semibold">Flow reports {project ? `· ${project.name}` : ''}</h1>
        <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">How work moves through the statuses, how long it takes and what is stuck.</p>
      </div>

      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => e.preventDefault()} aria-label="Flow report filters">
        <label className="text-[12px] space-y-1">
          <span className="block text-[color:var(--text-muted)]">From</span>
          <input type="date" className={field} value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        </label>
        <label className="text-[12px] space-y-1">
          <span className="block text-[color:var(--text-muted)]">To</span>
          <input type="date" className={field} value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} />
        </label>
        <label className="text-[12px] space-y-1">
          <span className="block text-[color:var(--text-muted)]">Board</span>
          <select className={field} value={board} onChange={(e) => setBoard(e.target.value)}>
            <option value="">Whole project</option>
            {boards.map((b) => (
              <option key={b._id} value={b._id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[12px] space-y-1">
          <span className="block text-[color:var(--text-muted)]">Type</span>
          <select className={field} value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All types</option>
            {(project?.issueTypes ?? []).map((t) => (
              <option key={t.id} value={t.name}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[12px] space-y-1">
          <span className="block text-[color:var(--text-muted)]">Label</span>
          <input className={`${field} w-32`} value={label} onChange={(e) => setLabel(e.target.value.trim())} placeholder="Any label" />
        </label>
        <label className="text-[12px] space-y-1">
          <span className="block text-[color:var(--text-muted)]">Assignee</span>
          <select className={field} value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">Anyone</option>
            <option value="unassigned">Unassigned</option>
            {members.map((m) => (
              <option key={m.user._id} value={m.user._id}>
                {m.user.name}
              </option>
            ))}
          </select>
        </label>
        {loading && <span className="text-xs text-[color:var(--text-muted)] pb-2">Loading…</span>}
      </form>

      {error && <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-500" role="alert">{error}</p>}

      {report && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              ['Cycle time (median)', days(report.cycleTime.p50), `85% within ${days(report.cycleTime.p85)}`],
              ['Lead time (median)', days(report.leadTime.p50), `85% within ${days(report.leadTime.p85)}`],
              ['Finished', String(report.finished.length), `${report.from} to ${report.to}`],
              ['In progress', String(report.ageingWip.length), `${report.ageingWip.filter((w) => w.beyondP85).length} older than 85% of finished work`],
            ].map(([title, value, hint]) => (
              <div key={title} className={card}>
                <p className="text-[11px] font-medium uppercase tracking-wider text-[color:var(--text-muted)]">{title}</p>
                <p className="text-2xl font-semibold mt-1">{value}</p>
                <p className="text-[11px] text-[color:var(--text-muted)] mt-1">{hint}</p>
              </div>
            ))}
          </div>

          <section className={card} aria-label="Cumulative flow">
            <h2 className="text-sm font-semibold mb-3">Cumulative flow</h2>
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={cfd}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                  <XAxis dataKey="date" stroke="var(--text-muted)" fontSize={11} tickFormatter={(v: string) => v.slice(5)} />
                  <YAxis stroke="var(--text-muted)" fontSize={11} allowDecimals={false} />
                  <Tooltip {...tooltip} />
                  <Legend />
                  {stack.map((s, i) => (
                    <Area key={s.name} type="monotone" dataKey={s.name} stackId="1" stroke={s.color || getChartColor(i)} fill={s.color || getChartColor(i)} fillOpacity={0.5} />
                  ))}
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </section>

          <div className="grid gap-5 xl:grid-cols-2">
            <section className={card} aria-label="Cycle and lead time">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-sm font-semibold">{measure === 'cycleDays' ? 'Cycle time' : 'Lead time'} of finished work</h2>
                <div className="flex rounded-lg border border-[color:var(--border-subtle)] p-0.5 text-xs" role="group" aria-label="Measure">
                  {(['cycleDays', 'leadDays'] as const).map((m) => (
                    <button key={m} type="button" aria-pressed={measure === m} onClick={() => setMeasure(m)} className={`px-2.5 py-1 rounded-md ${measure === m ? 'bg-[color:var(--accent)]/15 text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}>
                      {m === 'cycleDays' ? 'Cycle' : 'Lead'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <ScatterChart>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                    <XAxis dataKey="x" type="number" domain={['dataMin', 'dataMax']} stroke="var(--text-muted)" fontSize={11} tickFormatter={(v: number) => iso(v).slice(5)} name="Done" />
                    <YAxis dataKey="y" stroke="var(--text-muted)" fontSize={11} name="Days" unit=" d" />
                    <ZAxis range={[40, 40]} />
                    <Tooltip {...tooltip} formatter={(v, n) => (n === 'Done' ? iso(Number(v)) : `${v} d`)} />
                    {pct?.p50 != null && <ReferenceLine y={pct.p50} stroke="var(--text-muted)" strokeDasharray="4 4" label={{ value: `50%: ${pct.p50} d`, fontSize: 10, fill: 'var(--text-muted)' }} />}
                    {pct?.p85 != null && <ReferenceLine y={pct.p85} stroke="#f59e0b" strokeDasharray="4 4" label={{ value: `85%: ${pct.p85} d`, fontSize: 10, fill: '#f59e0b' }} />}
                    <Scatter data={points} fill="var(--accent)" />
                  </ScatterChart>
                </ResponsiveContainer>
              </div>
              <p className="text-[11px] text-[color:var(--text-muted)] mt-2">
                Cycle time runs from the first move into a started status to done; lead time from creation to done. 95% within {days(pct?.p95 ?? null)}.
              </p>
            </section>

            <section className={card} aria-label="Throughput">
              <h2 className="text-sm font-semibold mb-3">Weekly throughput</h2>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={report.throughput}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                    <XAxis dataKey="weekStart" stroke="var(--text-muted)" fontSize={11} tickFormatter={(v: string) => v.slice(5)} />
                    <YAxis stroke="var(--text-muted)" fontSize={11} allowDecimals={false} />
                    <Tooltip {...tooltip} />
                    <Bar dataKey="done" name="Finished" fill="var(--accent)" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>
          </div>

          <section className={card} aria-label="Ageing work in progress">
            <h2 className="text-sm font-semibold mb-1">Ageing work in progress</h2>
            <p className="text-[11px] text-[color:var(--text-muted)] mb-3">Open work in a started status, longest in its current status first. Amber: older than 85% of finished work took.</p>
            {report.ageingWip.length === 0 ? (
              <p className="text-sm text-[color:var(--text-muted)]">Nothing in progress.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
                      <th className="py-2 pr-2 font-medium">Issue</th>
                      <th className="py-2 px-2 font-medium">Status</th>
                      <th className="py-2 px-2 font-medium">Assignee</th>
                      <th className="py-2 px-2 font-medium text-right">In status</th>
                      <th className="py-2 pl-2 font-medium text-right">Since start</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[color:var(--border-subtle)]">
                    {report.ageingWip.map((w) => (
                      <tr key={w.key} className={w.beyondP85 ? 'text-amber-600 dark:text-amber-400' : ''}>
                        <td className="py-2 pr-2">
                          <Link to={`/projects/${projectId}/issues/${encodeURIComponent(w.key)}`} className="hover:underline">
                            <span className="font-mono text-[11px] mr-1.5">{w.key}</span>
                            {w.title}
                          </Link>
                        </td>
                        <td className="py-2 px-2">{w.status}</td>
                        <td className="py-2 px-2">{w.assignee ?? '—'}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{days(w.daysInStatus)}</td>
                        <td className="py-2 pl-2 text-right tabular-nums">{days(w.daysSinceStart)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
