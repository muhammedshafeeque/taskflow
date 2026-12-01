import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FiEdit2, FiPlus, FiTarget, FiTrash2 } from 'react-icons/fi';
import { useAuth } from '../../contexts/AuthContext';
import { api, crmApi, type SalesTarget, type SalesTargetList, type SalesTargetMetric, type User } from '../../lib/api';
import { canAny } from '../../utils/moduleAccess';
import { PersonSelect, toPeople } from '../../components/people';
import { btnPrimary, btnSecondary, errorOf, inputCls } from './crmFormat';

const METRIC_LABEL: Record<SalesTargetMetric, string> = { won_value: 'Won value', won_count: 'Deals won', new_leads: 'New leads' };
const STATUS: Record<SalesTarget['status'], { label: string; cls: string; bar: string }> = {
  met: { label: 'Met', cls: 'text-emerald-500', bar: 'bg-emerald-500' },
  on_track: { label: 'On track', cls: 'text-sky-500', bar: 'bg-[color:var(--accent)]' },
  behind: { label: 'Behind', cls: 'text-amber-500', bar: 'bg-amber-500' },
  missed: { label: 'Missed', cls: 'text-red-500', bar: 'bg-red-500' },
  no_target: { label: '—', cls: 'text-[color:var(--text-muted)]', bar: 'bg-[color:var(--text-muted)]' },
};

const pad = (n: number) => String(n).padStart(2, '0');
function periodNow(type: 'month' | 'quarter', d = new Date()) {
  return type === 'quarter' ? `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}
/** Step a period backwards or forwards. */
function shift(period: string, by: number): string {
  const q = /^(\d{4})-Q([1-4])$/.exec(period);
  if (q) {
    const i = Number(q[1]) * 4 + Number(q[2]) - 1 + by;
    return `${Math.floor(i / 4)}-Q${(i % 4) + 1}`;
  }
  const [y, m] = period.split('-').map(Number);
  const i = y * 12 + m - 1 + by;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
}
function periodName(period: string) {
  if (period.includes('Q')) return period.replace('-', ' ');
  const [y, m] = period.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}
const fmtValue = (t: Pick<SalesTarget, 'metric' | 'currency'>, n: number) =>
  t.metric === 'won_value' ? new Intl.NumberFormat(undefined, { style: 'currency', currency: t.currency || 'USD', maximumFractionDigits: 0 }).format(n) : String(n);

function ProgressRow({ t, onEdit, onDelete }: { t: SalesTarget; onEdit?: () => void; onDelete?: () => void }) {
  const st = STATUS[t.status];
  const pct = Math.min(100, t.percent ?? 0);
  return (
    <div className="py-3 space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="min-w-0 truncate">
          <span className="font-medium">{t.person?.name ?? t.team?.name}</span>
          {t.team && <span className="text-xs text-[color:var(--text-muted)]"> · team of {t.team.memberCount}</span>}
          <span className="text-xs text-[color:var(--text-muted)]"> · {METRIC_LABEL[t.metric]}</span>
        </span>
        <span className="flex items-center gap-2 tabular-nums">
          <span>
            {fmtValue(t, t.actual)} <span className="text-[color:var(--text-muted)]">/ {fmtValue(t, t.amount)}</span>
          </span>
          <span className={`text-xs font-medium ${st.cls}`}>{t.percent ?? 0}% · {st.label}</span>
          {onEdit && (
            <button type="button" onClick={onEdit} className="p-1 text-[color:var(--text-muted)] hover:text-[color:var(--accent)]" aria-label="Edit target">
              <FiEdit2 />
            </button>
          )}
          {onDelete && (
            <button type="button" onClick={onDelete} className="p-1 text-red-400" aria-label="Delete target">
              <FiTrash2 />
            </button>
          )}
        </span>
      </div>
      <div className="relative h-2 rounded-full bg-[color:var(--bg-page)] overflow-hidden">
        <div className={`h-full rounded-full ${st.bar}`} style={{ width: `${pct}%` }} />
        {t.expectedPercent != null && (
          <div className="absolute top-0 h-full w-px bg-[color:var(--text-muted)]/60" style={{ left: `${Math.min(100, t.expectedPercent)}%` }} title={`Where you'd expect to be today: ${t.expectedPercent}%`} />
        )}
      </div>
      {t.unconvertedDeals > 0 && (
        <p className="text-[11px] text-amber-500">
          {t.unconvertedDeals} won deal{t.unconvertedDeals === 1 ? '' : 's'} left out: no exchange rate to {t.currency}.
        </p>
      )}
    </div>
  );
}

type FormState = { _id?: string; subjectType: 'person' | 'team'; userId: string; teamId: string; metric: SalesTargetMetric; amount: string; currency: string; notes: string };

/** Sales targets for the CRM dashboard (AUT-48): what the viewer's CRM scope reaches, and setting them. */
export default function SalesTargetsPanel() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.crm.target.manage');
  const [periodType, setPeriodType] = useState<'month' | 'quarter'>('month');
  const [period, setPeriod] = useState(periodNow('month'));
  const [data, setData] = useState<SalesTargetList | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [people, setPeople] = useState<User[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    let stale = false;
    void crmApi.salesTargets(period, token).then((r) => {
      if (stale) return;
      if (r.success && r.data) {
        setData(r.data);
        setError('');
      } else setError(errorOf(r, 'Could not load targets.'));
    });
    return () => {
      stale = true;
    };
  }, [token, period, tick]);

  useEffect(() => {
    if (!token || !canManage) return;
    void api.get<User[]>('/core/people', token).then((r) => setPeople(Array.isArray(r.data) ? r.data : []));
  }, [token, canManage]);

  const switchType = (t: 'month' | 'quarter') => {
    setPeriodType(t);
    setPeriod(periodNow(t));
  };

  const save = async () => {
    if (!token || !form) return;
    setBusy(true);
    const body = form._id
      ? { amount: Number(form.amount), currency: form.currency || undefined, notes: form.notes }
      : {
          subjectType: form.subjectType,
          userId: form.subjectType === 'person' ? form.userId : undefined,
          teamId: form.subjectType === 'team' ? form.teamId : undefined,
          period,
          metric: form.metric,
          amount: Number(form.amount),
          currency: form.metric === 'won_value' ? form.currency || undefined : undefined,
          notes: form.notes || undefined,
        };
    const r = form._id ? await crmApi.updateSalesTarget(form._id, body, token) : await crmApi.createSalesTarget(body, token);
    setBusy(false);
    if (!r.success) return setError(errorOf(r, 'Could not save the target.'));
    setForm(null);
    setTick((x) => x + 1);
  };

  const remove = async (t: SalesTarget) => {
    if (!token || !window.confirm(`Delete the ${METRIC_LABEL[t.metric].toLowerCase()} target for ${t.person?.name ?? t.team?.name}?`)) return;
    const r = await crmApi.deleteSalesTarget(t._id, token);
    if (!r.success) return setError(errorOf(r, 'Could not delete the target.'));
    setTick((x) => x + 1);
  };

  const teams = (data?.targets ?? []).filter((t) => t.team);
  const persons = (data?.targets ?? []).filter((t) => t.person);
  const metCount = (data?.targets ?? []).filter((t) => t.status === 'met').length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[color:var(--border-subtle)] p-0.5 text-xs">
            {(['month', 'quarter'] as const).map((t) => (
              <button key={t} type="button" onClick={() => switchType(t)} className={`px-3 py-1 rounded-md capitalize ${periodType === t ? 'bg-[color:var(--accent-subtle)] text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}>
                {t}
              </button>
            ))}
          </div>
          <button type="button" className={btnSecondary} onClick={() => setPeriod(shift(period, -1))} aria-label="Previous period">‹</button>
          <span className="min-w-[9rem] text-center text-sm font-medium">{periodName(period)}</span>
          <button type="button" className={btnSecondary} onClick={() => setPeriod(shift(period, 1))} aria-label="Next period">›</button>
          {data && data.targets.length > 0 && <span className="text-xs text-[color:var(--text-muted)]">{metCount} of {data.targets.length} met</span>}
        </div>
        {canManage && (
          <button type="button" className={btnPrimary} onClick={() => setForm({ subjectType: 'person', userId: '', teamId: '', metric: 'won_value', amount: '', currency: '', notes: '' })}>
            <FiPlus /> Set target
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-500">{error}</p>}

      {data && data.targets.length === 0 && (
        <div className="rounded-2xl border border-dashed border-[color:var(--border-subtle)] p-8 text-center text-sm text-[color:var(--text-muted)]">
          <FiTarget className="mx-auto mb-2 text-xl" />
          No targets you can see for {periodName(period)}.{canManage ? ' Use Set target to add one.' : ''}
        </div>
      )}
      {[
        { title: 'Teams', rows: teams },
        { title: 'People', rows: persons },
      ]
        .filter((g) => g.rows.length)
        .map((g) => (
          <section key={g.title} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4">
            <h3 className="pt-3 text-xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)]">{g.title}</h3>
            <div className="divide-y divide-[color:var(--border-subtle)]">
              {g.rows.map((t) => (
                <ProgressRow
                  key={t._id}
                  t={t}
                  onEdit={t.canManage ? () => setForm({ _id: t._id, subjectType: t.subjectType, userId: t.person?._id ?? '', teamId: t.team?._id ?? '', metric: t.metric, amount: String(t.amount), currency: t.currency ?? '', notes: t.notes ?? '' }) : undefined}
                  onDelete={t.canManage ? () => remove(t) : undefined}
                />
              ))}
            </div>
          </section>
        ))}
      <p className="text-[11px] text-[color:var(--text-muted)]">
        Won value and deals count deals won in the period by their owner (converted with the workspace exchange rates); new leads count leads created in the period for their assignee. A team counts its members. The thin line marks where you would expect to be by today.
      </p>

      {form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setForm(null)}>
          <div className="w-full max-w-md space-y-3 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold">{form._id ? 'Edit target' : `New target for ${periodName(period)}`}</h3>
            {!form._id && (
              <>
                <div className="inline-flex rounded-lg border border-[color:var(--border-subtle)] p-0.5 text-xs">
                  {(['person', 'team'] as const).map((t) => (
                    <button key={t} type="button" onClick={() => setForm({ ...form, subjectType: t })} className={`px-3 py-1 rounded-md capitalize ${form.subjectType === t ? 'bg-[color:var(--accent-subtle)] text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}>
                      {t}
                    </button>
                  ))}
                </div>
                {form.subjectType === 'person' ? (
                  <PersonSelect value={form.userId} onChange={(v) => setForm({ ...form, userId: v })} people={toPeople(people)} placeholder="Choose a person…" aria-label="Person" />
                ) : (
                  <select className={inputCls} value={form.teamId} onChange={(e) => setForm({ ...form, teamId: e.target.value })} aria-label="Team">
                    <option value="">Choose a team…</option>
                    {(data?.settableTeams ?? []).map((t) => (
                      <option key={t._id} value={t._id}>{t.name}</option>
                    ))}
                  </select>
                )}
                <select className={inputCls} value={form.metric} onChange={(e) => setForm({ ...form, metric: e.target.value as SalesTargetMetric })} aria-label="Metric">
                  {(Object.keys(METRIC_LABEL) as SalesTargetMetric[]).map((m) => (
                    <option key={m} value={m}>{METRIC_LABEL[m]}</option>
                  ))}
                </select>
              </>
            )}
            <div className="flex gap-2">
              <input className={inputCls} type="number" min={0} step={form.metric === 'won_value' ? 'any' : 1} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} placeholder={form.metric === 'won_value' ? 'Amount' : 'How many'} aria-label="Target" />
              {form.metric === 'won_value' && (
                <input className={`${inputCls} !w-24 uppercase`} maxLength={3} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} placeholder="Base" aria-label="Currency" title="Leave empty for the company's base currency" />
              )}
            </div>
            <input className={inputCls} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Notes (optional)" maxLength={500} />
            <div className="flex justify-end gap-2">
              <button type="button" className={btnSecondary} onClick={() => setForm(null)}>Cancel</button>
              <button
                type="button"
                className={btnPrimary}
                onClick={save}
                disabled={busy || !(Number(form.amount) > 0) || (!form._id && (form.subjectType === 'person' ? !form.userId : !form.teamId))}
              >
                {busy ? 'Saving…' : 'Save target'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** "My sales targets" card for My work: the signed-in person's targets this month and quarter. Hidden when there are none. */
export function MySalesTargets() {
  const { token } = useAuth();
  const [rows, setRows] = useState<Array<SalesTarget & { periodLabel: string }> | null>(null);

  useEffect(() => {
    if (!token) return;
    let stale = false;
    const periods = [periodNow('month'), periodNow('quarter')];
    void Promise.all(periods.map((p) => crmApi.mySalesTargets(p, token))).then((res) => {
      if (stale) return;
      setRows(res.flatMap((r, i) => (r.success && r.data ? r.data.targets.map((t) => ({ ...t, periodLabel: periodName(periods[i]) })) : [])));
    });
    return () => {
      stale = true;
    };
  }, [token]);

  if (!rows?.length) return null;
  return (
    <section className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold inline-flex items-center gap-1.5">
          <FiTarget /> My sales targets
        </h3>
        <Link to="/crm?tab=targets" className="text-xs text-[color:var(--accent)] hover:underline">All targets →</Link>
      </div>
      <div className="divide-y divide-[color:var(--border-subtle)]">
        {rows.map((t) => (
          <div key={t._id}>
            <p className="pt-2 text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">{t.periodLabel}</p>
            <ProgressRow t={t} />
          </div>
        ))}
      </div>
    </section>
  );
}
