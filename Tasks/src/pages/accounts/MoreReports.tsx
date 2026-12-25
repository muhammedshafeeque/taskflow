import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api, downloadProtectedFile } from '../../lib/api';
import { GhostButton, PrimaryButton, Select, StatusPill, TextInput } from '../../components/moduleKit';

/** AUT-167: cash flow, profit and loss by project, comparisons, budget vs actual, and CSV or PDF export. */

const BASE = '/accounts/books';
const num = (n: unknown) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cls = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3';

function useReport<T>(path: string | null, tick = 0) {
  const { token } = useAuth();
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string }>({ path: null, data: null, error: '' });
  useEffect(() => {
    if (!token || !path) return;
    let live = true;
    api.get<T>(path, token).then((r) => {
      if (live) setState({ path, data: r.success ? (r.data ?? null) : null, error: r.success ? '' : (r.message ?? 'Could not load the report') });
    });
    return () => {
      live = false;
    };
  }, [token, path, tick]);
  // Only what belongs to the dates on screen.
  return state.path === path ? state : { path, data: null, error: '' };
}

/** Download buttons for a report, with the same filters as on screen. */
export function ExportButtons({ report, query }: { report: string; query: Record<string, string> }) {
  const { token } = useAuth();
  const [error, setError] = useState('');
  async function get(format: 'csv' | 'pdf') {
    if (!token) return;
    setError('');
    const q = new URLSearchParams({ ...query, format }).toString();
    const r = await downloadProtectedFile(`${BASE}/reports/${report}/export?${q}`, token, `${report}.${format}`);
    if (!r.success) setError(r.message ?? 'Could not export');
  }
  return (
    <>
      <GhostButton onClick={() => get('csv')}>Export CSV</GhostButton>
      <GhostButton onClick={() => get('pdf')}>Export PDF</GhostButton>
      {error && <span className="text-sm text-rose-500">{error}</span>}
    </>
  );
}

function Rows({ rows, label }: { rows: Array<{ accountId?: string; code?: string; name: string; amount: number }>; label?: string }) {
  return (
    <table className="w-full text-sm">
      <tbody>
        {rows.map((r, i) => (
          <tr key={r.accountId ?? i} className="border-b border-[color:var(--border-subtle)]">
            <td className="py-1.5 font-mono text-xs w-20">{r.code ?? ''}</td>
            <td>{r.name}</td>
            <td className="text-right tabular-nums">{num(r.amount)}</td>
          </tr>
        ))}
        {!rows.length && label && (
          <tr>
            <td colSpan={3} className="py-1.5 text-[color:var(--text-muted)]">
              {label}
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

function Total({ label, value, strong }: { label: string; value: unknown; strong?: boolean }) {
  return (
    <div className={`flex justify-between ${strong ? 'text-base font-bold' : 'text-sm font-semibold'}`}>
      <span>{label}</span>
      <span className={`tabular-nums ${Number(value) < 0 ? 'text-rose-500' : ''}`}>{num(value)}</span>
    </div>
  );
}

type Line = { accountId: string; code: string; name: string; amount: number };
type CashFlow = {
  netProfit: number;
  operating: { adjustments: Line[]; total: number };
  investing: { rows: Line[]; total: number };
  financing: { rows: Line[]; total: number };
  netChange: number;
  cashOpening: number;
  cashClosing: number;
  actualChange: number;
  reconciles: boolean;
  warnings?: string[];
};

export function CashFlowReport({ from, to }: { from: string; to: string }) {
  const { data, error } = useReport<CashFlow>(`${BASE}/reports/cash-flow?from=${from}&to=${to}`);
  if (error) return <p className="text-sm text-rose-500">{error}</p>;
  if (!data) return <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className={cls}>
        <h2 className="text-sm font-semibold">Operating activities</h2>
        <Rows rows={[{ name: 'Net profit', amount: data.netProfit }, ...data.operating.adjustments]} />
        <Total label="Cash from operating activities" value={data.operating.total} />
      </div>
      <div className="space-y-4">
        <div className={cls}>
          <h2 className="text-sm font-semibold">Investing activities</h2>
          <Rows rows={data.investing.rows} label="Nothing in this period" />
          <Total label="Cash from investing activities" value={data.investing.total} />
        </div>
        <div className={cls}>
          <h2 className="text-sm font-semibold">Financing activities</h2>
          <Rows rows={data.financing.rows} label="Nothing in this period" />
          <Total label="Cash from financing activities" value={data.financing.total} />
        </div>
      </div>
      <div className={cls}>
        <Total label="Net change in cash" value={data.netChange} strong />
        <Total label="Cash at the start" value={data.cashOpening} />
        <Total label="Cash at the end" value={data.cashClosing} />
        {data.reconciles ? (
          <StatusPill label="matches the bank accounts" tone="green" />
        ) : (
          <p className="text-sm text-amber-600">
            The bank accounts changed by {num(data.actualChange)}, not {num(data.netChange)}. Check that each account in the chart of accounts is in the right cash flow
            group, and that every entry has an exchange rate.
          </p>
        )}
        {(data.warnings ?? []).map((w) => (
          <p key={w} className="text-[12px] text-amber-600">
            {w}
          </p>
        ))}
      </div>
    </div>
  );
}

type ProjectRow = { projectId: string; name: string; key: string; income: number; expense: number; netProfit: number };
type ByProject = { rows: ProjectRow[]; noProject: { income: number; expense: number; netProfit: number }; total: { income: number; expense: number; netProfit: number } };
type ProjectPl = { project: { name: string }; income: Array<Line & { balance: number }>; expense: Array<Line & { balance: number }>; totalIncome: number; totalExpense: number; netProfit: number };

/** Every project's income, costs and profit; a project opens its own profit and loss. `projectId` opens one at once. */
export function ProjectProfitReport({ from, to, projectId }: { from: string; to: string; projectId?: string }) {
  const [open, setOpen] = useState<string | null>(projectId ?? null);
  const all = useReport<ByProject>(`${BASE}/reports/profit-loss-by-project?from=${from}&to=${to}`);
  const one = useReport<ProjectPl>(open ? `${BASE}/reports/profit-loss/project/${open}?from=${from}&to=${to}` : null);
  if (open) {
    const d = one.data;
    return (
      <div className={cls}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold">Profit and loss: {d?.project.name || 'project'}</h2>
          <div className="flex gap-2">
            <ExportButtons report="profit-loss" query={{ projectId: open, from, to }} />
            <GhostButton onClick={() => setOpen(null)}>All projects</GhostButton>
          </div>
        </div>
        {one.error && <p className="text-sm text-rose-500">{one.error}</p>}
        {d && (
          <>
            <Rows rows={d.income.map((x) => ({ ...x, amount: x.balance }))} label="No income" />
            <Total label="Total income" value={d.totalIncome} />
            <Rows rows={d.expense.map((x) => ({ ...x, amount: x.balance }))} label="No costs" />
            <Total label="Total costs" value={d.totalExpense} />
            <Total label="Net profit" value={d.netProfit} strong />
          </>
        )}
      </div>
    );
  }
  if (all.error) return <p className="text-sm text-rose-500">{all.error}</p>;
  if (!all.data) return <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>;
  const d = all.data;
  return (
    <div className={cls}>
      <p className="text-[12px] text-[color:var(--text-muted)]">From journal lines that name a project. Open a project for its accounts.</p>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
            <th className="py-1.5">Project</th>
            <th className="text-right">Income</th>
            <th className="text-right">Costs</th>
            <th className="text-right">Net profit</th>
          </tr>
        </thead>
        <tbody>
          {d.rows.map((r) => (
            <tr key={r.projectId} className="border-b border-[color:var(--border-subtle)]">
              <td className="py-1.5">
                <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => setOpen(r.projectId)}>
                  {r.key ? `${r.key} · ${r.name}` : r.name}
                </button>
              </td>
              <td className="text-right tabular-nums">{num(r.income)}</td>
              <td className="text-right tabular-nums">{num(r.expense)}</td>
              <td className={`text-right tabular-nums ${r.netProfit < 0 ? 'text-rose-500' : ''}`}>{num(r.netProfit)}</td>
            </tr>
          ))}
          <tr className="border-b border-[color:var(--border-subtle)] text-[color:var(--text-muted)]">
            <td className="py-1.5">No project</td>
            <td className="text-right tabular-nums">{num(d.noProject.income)}</td>
            <td className="text-right tabular-nums">{num(d.noProject.expense)}</td>
            <td className="text-right tabular-nums">{num(d.noProject.netProfit)}</td>
          </tr>
          <tr className="font-semibold">
            <td className="py-1.5">Total</td>
            <td className="text-right tabular-nums">{num(d.total.income)}</td>
            <td className="text-right tabular-nums">{num(d.total.expense)}</td>
            <td className="text-right tabular-nums">{num(d.total.netProfit)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

type Compared = {
  current: { from: string | null; to: string };
  previous: { from: string | null; to: string };
  rows: Array<{ accountId: string; code: string; name: string; current: number; previous: number; change: number; changePercent: number | null }>;
};

export function CompareReport({ from, to }: { from: string; to: string }) {
  const [report, setReport] = useState('profit-loss');
  const [compare, setCompare] = useState('previous_period');
  const query = { from, to, compare };
  const { data, error } = useReport<Compared>(`${BASE}/reports/compare/${report}?${new URLSearchParams(query).toString()}`);
  const span = (p: { from: string | null; to: string }) => (p.from ? `${p.from} to ${p.to}` : `on ${p.to}`);
  return (
    <div className={cls}>
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Report to compare" value={report} onChange={(e) => setReport(e.target.value)} className="w-48">
          <option value="profit-loss">Profit and loss</option>
          <option value="balance-sheet">Balance sheet</option>
          <option value="trial-balance">Trial balance</option>
          <option value="cash-flow">Cash flow</option>
        </Select>
        <Select aria-label="Compare with" value={compare} onChange={(e) => setCompare(e.target.value)} className="w-48">
          <option value="previous_period">The period before</option>
          <option value="previous_year">The year before</option>
        </Select>
        <div className="ml-auto flex gap-2">
          <ExportButtons report={`compare-${report}`} query={query} />
        </div>
      </div>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {data && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
              <th className="py-1.5">Code</th>
              <th>Account</th>
              <th className="text-right">{span(data.current)}</th>
              <th className="text-right">{span(data.previous)}</th>
              <th className="text-right">Change</th>
              <th className="text-right">%</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.accountId} className="border-b border-[color:var(--border-subtle)]">
                <td className="py-1.5 font-mono text-xs">{r.code}</td>
                <td>{r.name}</td>
                <td className="text-right tabular-nums">{num(r.current)}</td>
                <td className="text-right tabular-nums">{num(r.previous)}</td>
                <td className={`text-right tabular-nums ${r.change < 0 ? 'text-rose-500' : r.change > 0 ? 'text-emerald-600' : ''}`}>{num(r.change)}</td>
                <td className="text-right tabular-nums">{r.changePercent === null ? '' : `${r.changePercent}%`}</td>
              </tr>
            ))}
            {!data.rows.length && (
              <tr>
                <td colSpan={6} className="py-2 text-[color:var(--text-muted)]">
                  Nothing posted in either period.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

type BudgetRow = { accountId: string; code: string; name: string; type: 'income' | 'expense'; budget: number; actual: number; variance: number; variancePercent: number | null; favourable: boolean };
type BudgetVsActual = { months: string[]; rows: BudgetRow[]; totals: { income: { budget: number; actual: number }; expense: { budget: number; actual: number }; netProfit: { budget: number; actual: number } } };
type ChartAccount = { _id: string; code: string; name: string; type: string; active?: boolean };

/** The months a date range covers, at most 12 for editing. */
export function monthsOf(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7));
  while ((y < ty || (y === ty && m <= tm)) && out.length < 12) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export function BudgetReport({ from, to, canEdit }: { from: string; to: string; canEdit: boolean }) {
  const { token } = useAuth();
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState(false);
  const months = useMemo(() => monthsOf(from, to), [from, to]);
  const range = months.length ? `from=${months[0]}&to=${months[months.length - 1]}` : null;
  const report = useReport<BudgetVsActual>(range ? `${BASE}/reports/budget-vs-actual?${range}` : null, tick);
  if (!range) return <p className="text-sm text-rose-500">Pick a start date before the end date.</p>;
  if (editing && token) return <BudgetEditor months={months} onDone={() => (setEditing(false), setTick((t) => t + 1))} />;
  const d = report.data;
  return (
    <div className={cls}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-[12px] text-[color:var(--text-muted)] mr-auto">
          {months[0]} to {months[months.length - 1]}. Under budget on costs, or over on income, is shown in green.
        </p>
        <ExportButtons report="budget-vs-actual" query={{ from: months[0], to: months[months.length - 1] }} />
        {canEdit && <PrimaryButton onClick={() => setEditing(true)}>Edit budgets</PrimaryButton>}
      </div>
      {report.error && <p className="text-sm text-rose-500">{report.error}</p>}
      {d && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
              <th className="py-1.5">Code</th>
              <th>Account</th>
              <th className="text-right">Budget</th>
              <th className="text-right">Actual</th>
              <th className="text-right">Difference</th>
            </tr>
          </thead>
          <tbody>
            {d.rows.map((r) => (
              <tr key={r.accountId} className="border-b border-[color:var(--border-subtle)]">
                <td className="py-1.5 font-mono text-xs">{r.code}</td>
                <td>{r.name}</td>
                <td className="text-right tabular-nums">{num(r.budget)}</td>
                <td className="text-right tabular-nums">{num(r.actual)}</td>
                <td className={`text-right tabular-nums ${r.favourable ? 'text-emerald-600' : 'text-rose-500'}`}>
                  {num(r.variance)}
                  {r.variancePercent === null ? '' : ` (${r.variancePercent}%)`}
                </td>
              </tr>
            ))}
            {!d.rows.length && (
              <tr>
                <td colSpan={5} className="py-2 text-[color:var(--text-muted)]">
                  No budgets or income and costs in these months.
                </td>
              </tr>
            )}
            <tr className="font-semibold">
              <td />
              <td className="py-1.5">Net profit</td>
              <td className="text-right tabular-nums">{num(d.totals.netProfit.budget)}</td>
              <td className="text-right tabular-nums">{num(d.totals.netProfit.actual)}</td>
              <td className="text-right tabular-nums">{num(d.totals.netProfit.actual - d.totals.netProfit.budget)}</td>
            </tr>
          </tbody>
        </table>
      )}
    </div>
  );
}

/** A grid of income and cost accounts by month. Cells left empty have no budget. */
function BudgetEditor({ months, onDone }: { months: string[]; onDone: () => void }) {
  const { token } = useAuth();
  const chart = useReport<ChartAccount[]>(`${BASE}/chart`);
  const saved = useReport<{ rows: Array<{ accountId: string; month: string; amount: number }> }>(`${BASE}/budgets?from=${months[0]}&to=${months[months.length - 1]}`);
  const [cells, setCells] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const accounts = (chart.data ?? []).filter((a) => (a.type === 'income' || a.type === 'expense') && a.active !== false);
  const value = (accountId: string, month: string) => {
    const k = `${accountId}|${month}`;
    if (k in cells) return cells[k];
    const s = saved.data?.rows.find((r) => r.accountId === accountId && r.month === month);
    return s ? String(s.amount) : '';
  };
  async function save() {
    if (!token) return;
    const items = [...touched].map((k) => {
      const [accountId, month] = k.split('|');
      return { accountId, month, amount: cells[k] === '' ? null : cells[k] };
    });
    if (!items.length) return onDone();
    setBusy(true);
    setError('');
    const r = await api.put(`${BASE}/budgets`, { items }, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the budgets');
    onDone();
  }
  return (
    <div className={cls}>
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold mr-auto">Budgets by month</h2>
        <GhostButton onClick={onDone}>Cancel</GhostButton>
        <PrimaryButton onClick={save} disabled={busy}>
          Save budgets
        </PrimaryButton>
      </div>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <div className="overflow-x-auto">
        <table className="text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
              <th className="py-1.5 pr-3">Account</th>
              {months.map((m) => (
                <th key={m} className="px-1 text-right">
                  {m}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a._id}>
                <td className="py-1 pr-3 whitespace-nowrap">
                  <span className="font-mono text-xs">{a.code}</span> {a.name}
                </td>
                {months.map((m) => (
                  <td key={m} className="px-1">
                    <TextInput
                      aria-label={`${a.name} ${m}`}
                      inputMode="decimal"
                      className="w-24 text-right"
                      value={value(a._id, m)}
                      onChange={(e) => {
                        const k = `${a._id}|${m}`;
                        const v = e.target.value;
                        setCells((c) => ({ ...c, [k]: v }));
                        setTouched((t) => new Set(t).add(k));
                      }}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
