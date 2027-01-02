import { useCallback, useEffect, useState, type DragEvent } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { canAny } from '../../utils/moduleAccess';
import { money } from '../../components/moduleFormat';
import { PrimaryButton, SectionPage, StatusPill, TextInput } from '../../components/moduleKit';
import { buildTree, canMove, type OrgNode, type OrgTree } from './orgChartTree';
import { useLoad } from '../../lib/useLoad';

/** AUT-188: the org chart, the headcount plan and people analytics. */

type Plan = { quarter: string; rows: Array<{ department: string; approved: number; filled: number; open: number; available: number; overPlan: number; planned: boolean; budget?: number | null; annualCost?: number; currency?: string | null }> };
type Month = {
  month: string;
  headcount: number;
  joiners: number;
  leavers: number;
  voluntaryLeavers: number;
  involuntaryLeavers: number;
  attritionRate: number;
  avgTimeToHireDays: number | null;
  tenureBands?: { under1: number; from1to3: number; from3to5: number; over5: number };
  spanOfControl?: { managers: number; average: number; max: number };
  leaverReasons?: Array<{ reason: string; count: number }>;
  byDepartment: Array<{ department: string; headcount: number; joiners: number; leavers: number; monthlyCost?: number; currency?: string }>;
  diversity?: Record<string, Record<string, number>>;
};

function Card({ node, onDrop, dragging, setDragging }: { node: OrgTree; onDrop: (who: string, to: string) => void; dragging: string | null; setDragging: (id: string | null) => void }) {
  const allowDrop = (e: DragEvent) => {
    if (dragging && dragging !== node.id) e.preventDefault();
  };
  return (
    <li className="ml-4 mt-2">
      <div
        draggable={!node.open}
        onDragStart={() => setDragging(node.id)}
        onDragEnd={() => setDragging(null)}
        onDragOver={allowDrop}
        onDrop={(e) => {
          e.preventDefault();
          if (dragging) onDrop(dragging, node.id);
        }}
        className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-[13px] ${node.open ? 'border-dashed border-[color:var(--border-subtle)] text-[color:var(--text-muted)]' : 'border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]'}`}
      >
        {node.avatarUrl ? <img src={node.avatarUrl} alt="" className="h-6 w-6 rounded-full" /> : <span className="h-6 w-6 rounded-full bg-[color:var(--bg-elevated)]" />}
        <span className="font-medium">{node.name}</span>
        {node.designation && <span className="text-[color:var(--text-muted)]">{node.designation}</span>}
        {node.level && <StatusPill label={node.level} />}
      </div>
      {node.children.length > 0 && (
        <ul className="border-l border-[color:var(--border-subtle)] pl-2">
          {node.children.map((c) => <Card key={c.id} node={c} onDrop={onDrop} dragging={dragging} setDragging={setDragging} />)}
        </ul>
      )}
    </li>
  );
}

function OrgChart({ token, canMoveAny }: { token: string; canMoveAny: boolean }) {
  const [department, setDepartment] = useState('');
  const [data, setData] = useState<{ nodes: OrgNode[]; roots: string[]; departments: string[] } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    const r = await api.get<{ nodes: OrgNode[]; roots: string[]; departments: string[] }>(`/hrms/org-chart${department ? `?department=${encodeURIComponent(department)}` : ''}`, token);
    if (r.success && r.data) setData(r.data);
  }, [token, department]);
  useLoad(`org|${token}|${department}`, () => load());
  if (!data) return null;

  async function move(who: string, to: string) {
    setMsg('');
    if (!canMoveAny || !data || !canMove(data.nodes, who, to)) return;
    const name = (id: string) => data.nodes.find((n) => n.id === id)?.name ?? '';
    if (!confirm(`Propose moving ${name(who)} to report to ${name(to)}? It goes for approval as a job change.`)) return;
    const r = await api.post('/hrms/org-chart/move', { employeeId: who, managerId: to }, token);
    setMsg(r.success ? `Proposed: ${name(who)} to report to ${name(to)}. It shows on the chart once approved.` : r.message ?? 'Could not propose the move');
  }

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Org chart</h2>
        <select className="h-8 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 text-[13px]" value={department} onChange={(e) => setDepartment(e.target.value)}>
          <option value="">All departments</option>
          {data.departments.map((d) => <option key={d}>{d}</option>)}
        </select>
      </div>
      {canMoveAny && <p className="text-[12px] text-[color:var(--text-muted)]">Drag a person onto their new manager to propose the change.</p>}
      {msg && <p className="text-[12px]">{msg}</p>}
      <ul className="-ml-4">{buildTree(data.nodes, data.roots).map((t) => <Card key={t.id} node={t} onDrop={(w, to) => void move(w, to)} dragging={dragging} setDragging={setDragging} />)}</ul>
    </section>
  );
}

function HeadcountPlan({ token, canPlan }: { token: string; canPlan: boolean }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [edit, setEdit] = useState<{ department: string; approvedPositions: string; budget: string } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async (quarter?: string) => {
    const r = await api.get<Plan>(`/hrms/headcount-plan${quarter ? `?quarter=${quarter}` : ''}`, token);
    if (r.success && r.data) setPlan(r.data);
  }, [token]);
  useLoad(`plan|${token}`, () => load());
  if (!plan) return null;
  const showPay = plan.rows.some((r) => r.budget !== undefined);

  async function save() {
    if (!edit || !plan) return;
    const r = await api.put<Plan>('/hrms/headcount-plan', { department: edit.department, quarter: plan.quarter, approvedPositions: Number(edit.approvedPositions), budget: edit.budget === '' ? undefined : Number(edit.budget) }, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setPlan(r.data);
    setEdit(null);
  }

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Headcount plan, {plan.quarter}</h2>
        <TextInput className="w-32" defaultValue={plan.quarter} onBlur={(e) => void load(e.target.value.toUpperCase())} aria-label="Quarter" />
      </div>
      <table className="w-full text-[13px]">
        <thead className="text-left text-[color:var(--text-muted)]">
          <tr><th>Department</th><th>Approved</th><th>In post</th><th>Hiring</th><th>Still to fill</th>{showPay && <th>Budget</th>}{showPay && <th>Yearly cost</th>}<th /></tr>
        </thead>
        <tbody>
          {plan.rows.map((r) => (
            <tr key={r.department} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5">{r.department}</td>
              <td>{r.planned ? r.approved : '—'}</td>
              <td>{r.filled}</td>
              <td>{r.open}</td>
              <td>{r.overPlan ? <StatusPill label={`${r.overPlan} over plan`} tone="amber" /> : r.available}</td>
              {showPay && <td>{r.budget != null ? money(r.budget, r.currency ?? 'USD') : '—'}</td>}
              {showPay && <td>{r.annualCost != null ? money(r.annualCost, r.currency ?? 'USD') : '—'}</td>}
              <td className="text-right">{canPlan && <button type="button" className="text-[12px] text-[color:var(--accent)]" onClick={() => setEdit({ department: r.department, approvedPositions: String(r.approved), budget: r.budget != null ? String(r.budget) : '' })}>Set plan</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {edit && (
        <div className="flex flex-wrap items-end gap-2 text-[12px]">
          <span className="font-medium">{edit.department}</span>
          <label>Approved positions<TextInput type="number" min={0} value={edit.approvedPositions} onChange={(e) => setEdit({ ...edit, approvedPositions: e.target.value })} /></label>
          {showPay && <label>Budget<TextInput type="number" min={0} value={edit.budget} onChange={(e) => setEdit({ ...edit, budget: e.target.value })} /></label>}
          <PrimaryButton onClick={() => void save()}>Save</PrimaryButton>
          {error && <span className="text-rose-500">{error}</span>}
        </div>
      )}
    </section>
  );
}

function Analytics({ token }: { token: string }) {
  const [data, setData] = useState<{ series: Month[]; minGroupSize: number } | null>(null);
  useEffect(() => {
    api.get<{ series: Month[]; minGroupSize: number }>('/hrms/analytics?months=12', token).then((r) => r.success && r.data && setData(r.data));
  }, [token]);
  if (!data) return null;
  const last = data.series[data.series.length - 1];
  const peak = Math.max(1, ...data.series.map((m) => m.headcount));
  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-3">
      <h2 className="text-sm font-semibold">People over the last 12 months</h2>
      <div className="flex items-end gap-1 h-24" aria-label="Headcount by month">
        {data.series.map((m) => (
          <div key={m.month} className="flex-1 flex flex-col items-center gap-1" title={`${m.month}: ${m.headcount} people, ${m.joiners} joined, ${m.leavers} left`}>
            <div className="w-full rounded-t bg-[color:var(--accent)]/70" style={{ height: `${(m.headcount / peak) * 80}px` }} />
            <span className="text-[10px] text-[color:var(--text-muted)]">{m.month.slice(5)}</span>
          </div>
        ))}
      </div>
      <table className="w-full text-[13px]">
        <thead className="text-left text-[color:var(--text-muted)]"><tr><th>Month</th><th>People</th><th>Joined</th><th>Left (chose to / not)</th><th>Attrition</th><th>Days to hire</th></tr></thead>
        <tbody>
          {data.series.map((m) => (
            <tr key={m.month} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1">{m.month}</td>
              <td>{m.headcount}</td>
              <td>{m.joiners}</td>
              <td>{m.leavers} ({m.voluntaryLeavers} / {m.involuntaryLeavers})</td>
              <td>{m.attritionRate}%</td>
              <td>{m.avgTimeToHireDays ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {last && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-[13px]">
          <div>
            <div className="font-medium">Time here</div>
            {last.tenureBands && <div>Under 1 year {last.tenureBands.under1} · 1 to 3 {last.tenureBands.from1to3} · 3 to 5 {last.tenureBands.from3to5} · Over 5 {last.tenureBands.over5}</div>}
            {last.spanOfControl && <div className="text-[color:var(--text-muted)]">{last.spanOfControl.managers} managers, {last.spanOfControl.average} reports each on average, {last.spanOfControl.max} at most</div>}
          </div>
          <div>
            <div className="font-medium">By department</div>
            {last.byDepartment.map((d) => <div key={d.department}>{d.department}: {d.headcount}{d.monthlyCost != null ? `, ${money(d.monthlyCost, d.currency || 'USD')} a month` : ''}</div>)}
          </div>
          <div>
            <div className="font-medium">Why people left this year</div>
            {data.series.flatMap((m) => m.leaverReasons ?? []).reduce<Array<{ reason: string; count: number }>>((acc, r) => {
              const hit = acc.find((a) => a.reason === r.reason);
              if (hit) hit.count += r.count;
              else acc.push({ ...r });
              return acc;
            }, []).map((r) => <div key={r.reason}>{r.reason}: {r.count}</div>)}
            {last.diversity && (
              <div className="mt-2">
                <div className="font-medium">Diversity (groups of {data.minGroupSize} or more)</div>
                {Object.entries(last.diversity).map(([field, counts]) => <div key={field}>{Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ') || `Every group is under ${data.minGroupSize}`}</div>)}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

const ATTRITION_PERIODS = [
  { months: 3, label: 'Last 3 months' },
  { months: 6, label: 'Last 6 months' },
  { months: 12, label: 'Last 12 months' },
  { months: 24, label: 'Last 2 years' },
];

/** AUT-444: why people left, from accepted resignations, over a period you choose. */
function AttritionReport({ token }: { token: string }) {
  const [months, setMonths] = useState(12);
  const [rows, setRows] = useState<Array<{ reason: string; count: number }> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const from = new Date();
    from.setMonth(from.getMonth() - months);
    let stale = false;
    api.get<Array<{ reason: string; count: number }>>(`/hrms/resignations/attrition?from=${from.toISOString().slice(0, 10)}`, token).then((r) => {
      if (stale) return;
      if (r.success && Array.isArray(r.data)) {
        setRows(r.data);
        setError('');
      } else setError(r.message ?? 'Could not load the attrition report');
    });
    return () => {
      stale = true;
    };
  }, [token, months]);
  const total = (rows ?? []).reduce((n, r) => n + r.count, 0);
  const top = Math.max(1, ...(rows ?? []).map((r) => r.count));
  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-3" aria-label="Attrition by reason">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Attrition by reason</h2>
          <p className="text-xs text-[color:var(--text-muted)]">Accepted resignations, by the reason given.</p>
        </div>
        <select aria-label="Period" value={months} onChange={(e) => setMonths(Number(e.target.value))} className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-[13px]">
          {ATTRITION_PERIODS.map((p) => (
            <option key={p.months} value={p.months}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}
      {rows && rows.length === 0 && <p className="text-[13px] text-[color:var(--text-muted)]">No accepted resignations in this period.</p>}
      {rows && rows.length > 0 && (
        <ul className="space-y-1.5 text-[13px]">
          {rows.map((r) => (
            <li key={r.reason} className="flex items-center gap-2">
              <span className="w-40 shrink-0 truncate" title={r.reason}>
                {r.reason || 'No reason given'}
              </span>
              <span className="h-2 rounded-full bg-[color:var(--accent)]" style={{ width: `${Math.max(4, (r.count / top) * 60)}%` }} />
              <span className="text-[color:var(--text-muted)]">
                {r.count} ({Math.round((r.count / total) * 100)}%)
              </span>
            </li>
          ))}
          <li className="pt-1 text-[color:var(--text-muted)]">{total} in all</li>
        </ul>
      )}
    </section>
  );
}

export function HrmsOrgPlanning() {
  const { token, user } = useAuth();
  if (!token) return null;
  return (
    <SectionPage title="Org chart and planning" subtitle="Who reports to whom, positions against the plan, and how the team has changed. You see the people your HR access reaches.">
      <OrgChart token={token} canMoveAny={canAny(user, 'taskflow.hr.job_change.request')} />
      {canAny(user, 'taskflow.hr.dashboard.read', 'taskflow.hr.hiring_request.approve', 'taskflow.hr.hiring_request.create') && <HeadcountPlan token={token} canPlan={canAny(user, 'taskflow.hr.hiring_request.approve', 'taskflow.hr.policy.manage')} />}
      {canAny(user, 'taskflow.hr.dashboard.read') && <Analytics token={token} />}
      {canAny(user, 'taskflow.hr.dashboard.read', 'taskflow.hr.employee.update') && <AttritionReport token={token} />}
    </SectionPage>
  );
}
