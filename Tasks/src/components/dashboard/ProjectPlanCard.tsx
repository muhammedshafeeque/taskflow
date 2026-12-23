import { useState, type FormEvent } from 'react';
import { projectsApi, type ProjectPlan, type ProjectPlanInput } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { useAuth } from '../../contexts/useAuth';
import { userHasPermission } from '../../utils/permissions';
import { Card } from './PmWidgets';
import { fmtDate } from './pmFormat';

/** Schedule and budget against actuals for one project, with editing and the change history (AUT-126). */

const FIELD_LABEL: Record<string, string> = {
  startDate: 'Start',
  targetEndDate: 'Target end',
  phase: 'Phase',
  budgetHours: 'Hour budget',
  budgetAmount: 'Money budget',
  budgetCurrency: 'Currency',
};

const PLAN_TONE: Record<'ok' | 'at_risk' | 'off_track', { label: string; cls: string }> = {
  ok: { label: 'On plan', cls: 'bg-emerald-500/15 text-emerald-500' },
  at_risk: { label: 'At risk', cls: 'bg-amber-500/15 text-amber-500' },
  off_track: { label: 'Off plan', cls: 'bg-red-500/15 text-red-500' },
};

const fmtNum = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
const fmtMoney = (n: number, currency?: string | null) => {
  try {
    return currency ? n.toLocaleString(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }) : fmtNum(n);
  } catch {
    return `${fmtNum(n)} ${currency ?? ''}`.trim();
  }
};

function Burn({ label, pct, detail }: { label: string; pct: number | null | undefined; detail: string }) {
  const width = Math.min(100, Math.max(0, pct ?? 0));
  const tone = pct == null ? 'bg-[color:var(--text-muted)]' : pct > 100 ? 'bg-red-500' : pct >= 90 ? 'bg-amber-500' : 'bg-[color:var(--accent)]';
  return (
    <div>
      <div className="flex justify-between text-[12px]">
        <span className="text-[color:var(--text-muted)]">{label}</span>
        <span className={pct != null && pct > 100 ? 'text-red-500 font-medium' : ''}>{pct == null ? '—' : `${fmtNum(pct)}%`}</span>
      </div>
      <div className="h-1.5 mt-1 rounded-full bg-[color:var(--bg-page)] overflow-hidden" role="progressbar" aria-label={label} aria-valuenow={pct ?? 0}>
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${width}%` }} />
      </div>
      <p className="text-[11px] text-[color:var(--text-muted)] mt-1">{detail}</p>
    </div>
  );
}

function describe(field: string, v: string | number | null) {
  if (v == null || v === '') return 'none';
  if (field === 'startDate' || field === 'targetEndDate') return fmtDate(String(v), { day: 'numeric', month: 'short', year: 'numeric' });
  if (field === 'budgetHours') return `${fmtNum(Number(v))} h`;
  if (field === 'budgetAmount') return fmtNum(Number(v));
  return String(v);
}

export function ProjectPlanCard({ projectId, token, canEdit, onSaved }: { projectId: string; token: string; canEdit: boolean; onSaved?: () => void }) {
  const [plan, setPlan] = useState<ProjectPlan | null>(null);
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const { user } = useAuth();
  // The phase list is shared by every project in the workspace.
  const canManagePhases = userHasPermission(Array.isArray(user?.permissions) ? user.permissions : [], 'project.project.update');
  const [phaseText, setPhaseText] = useState<string | null>(null);

  async function savePhases() {
    if (phaseText == null || !plan) return;
    const res = await projectsApi.setPhases(phaseText.split(',').map((p) => p.trim()).filter(Boolean), token);
    if (!res.success || !res.data) {
      setError((res as { message?: string }).message ?? 'Could not save the phases');
      return;
    }
    setPlan({ ...plan, phases: res.data });
    setPhaseText(null);
    setError('');
  }

  useLoad(`${projectId}|${token}`, async (active) => {
    const res = await projectsApi.getPlan(projectId, token);
    if (active() && res.success && res.data) setPlan(res.data);
  });

  function startEdit() {
    if (!plan) return;
    setForm({
      startDate: plan.startDate ?? '',
      targetEndDate: plan.targetEndDate ?? '',
      phase: plan.phase ?? '',
      budgetHours: plan.budgetHours != null ? String(plan.budgetHours) : '',
      budgetAmount: plan.budgetAmount != null ? String(plan.budgetAmount) : '',
      budgetCurrency: plan.budgetCurrency ?? '',
      reason: '',
    });
    setError('');
    setEditing(true);
  }

  // A reason is needed when a date or budget that was already set changes.
  const needsReason =
    plan != null &&
    (['startDate', 'targetEndDate', 'budgetHours', 'budgetAmount', 'budgetCurrency'] as const).some((f) => {
      const before = plan[f];
      if (before == null) return false;
      const now = (form[f] ?? '').trim();
      if (f === 'budgetHours' || f === 'budgetAmount') return now === '' || Number(now) !== before;
      return now.toUpperCase() !== String(before).toUpperCase();
    });

  async function save(e: FormEvent) {
    e.preventDefault();
    const num = (s: string) => (s.trim() === '' ? null : Number(s));
    const body: ProjectPlanInput = {
      startDate: form.startDate || null,
      targetEndDate: form.targetEndDate || null,
      phase: form.phase || null,
      budgetHours: num(form.budgetHours ?? ''),
      budgetAmount: num(form.budgetAmount ?? ''),
      budgetCurrency: form.budgetCurrency?.trim() ? form.budgetCurrency.trim().toUpperCase() : null,
      ...(form.reason?.trim() ? { reason: form.reason.trim() } : {}),
    };
    if ([body.budgetHours, body.budgetAmount].some((n) => n != null && (Number.isNaN(n) || n < 0))) {
      setError('Budgets must be zero or more');
      return;
    }
    if (needsReason && !body.reason) {
      setError('Give a reason for changing the dates or the budget');
      return;
    }
    setSaving(true);
    const res = await projectsApi.updatePlan(projectId, body, token);
    setSaving(false);
    if (!res.success || !res.data) {
      setError((res as { message?: string }).message ?? 'Could not save the plan');
      return;
    }
    setPlan(res.data.plan);
    setEditing(false);
    onSaved?.();
  }

  if (!plan) return <div className="h-40 rounded-2xl skeleton" />;
  const hasPlan = Boolean(plan.startDate || plan.targetEndDate || plan.phase || plan.budgetHours != null || plan.budgetAmount != null);
  const input = 'h-9 w-full px-2.5 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm';

  return (
    <Card
      title="Schedule & budget"
      subtitle="Planned dates and budget against time logged on this project"
      actions={
        <div className="flex items-center gap-2">
          {plan.planHealth && (
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${PLAN_TONE[plan.planHealth].cls}`}>{PLAN_TONE[plan.planHealth].label}</span>
          )}
          {canEdit && !editing && (
            <button type="button" onClick={startEdit} className="text-xs px-2.5 h-7 rounded-lg border border-[color:var(--border-subtle)] hover:border-[color:var(--accent)]/50">
              {hasPlan ? 'Edit' : 'Set plan'}
            </button>
          )}
        </div>
      }
    >
      {editing ? (
        <form onSubmit={save} className="space-y-3" aria-label="Edit schedule and budget">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Start</span>
              <input type="date" className={input} value={form.startDate ?? ''} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
            </label>
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Target end</span>
              <input type="date" className={input} value={form.targetEndDate ?? ''} onChange={(e) => setForm({ ...form, targetEndDate: e.target.value })} />
            </label>
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Phase</span>
              <select className={input} value={form.phase ?? ''} onChange={(e) => setForm({ ...form, phase: e.target.value })}>
                <option value="">No phase</option>
                {plan.phases.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Hour budget</span>
              <input type="number" min={0} step="any" className={input} value={form.budgetHours ?? ''} onChange={(e) => setForm({ ...form, budgetHours: e.target.value })} placeholder="Hours" />
            </label>
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Money budget</span>
              <input type="number" min={0} step="any" className={input} value={form.budgetAmount ?? ''} onChange={(e) => setForm({ ...form, budgetAmount: e.target.value })} placeholder="Amount" />
            </label>
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Currency</span>
              <input className={input} maxLength={3} value={form.budgetCurrency ?? ''} onChange={(e) => setForm({ ...form, budgetCurrency: e.target.value.toUpperCase() })} placeholder="e.g. USD" />
            </label>
          </div>
          <label className="block text-[12px] space-y-1">
            <span className="text-[color:var(--text-muted)]">Reason {needsReason ? '(needed when dates or a budget change)' : '(optional)'}</span>
            <input className={input} maxLength={500} value={form.reason ?? ''} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Why the plan changes" />
          </label>
          {canManagePhases &&
            (phaseText == null ? (
              <button type="button" className="text-[12px] text-[color:var(--accent)] hover:underline" onClick={() => setPhaseText(plan.phases.join(', '))}>
                Edit the phase list for all projects
              </button>
            ) : (
              <div className="flex gap-2 items-end">
                <label className="flex-1 text-[12px] space-y-1">
                  <span className="text-[color:var(--text-muted)]">Phases for all projects, in order, separated by commas</span>
                  <input className={input} value={phaseText} onChange={(e) => setPhaseText(e.target.value)} />
                </label>
                <button type="button" onClick={() => void savePhases()} className="h-9 px-3 rounded-lg text-xs border border-[color:var(--border-subtle)]">
                  Save phases
                </button>
              </div>
            ))}
          {error && <p className="text-[12px] text-red-500" role="alert">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={saving} className="btn-primary h-8 px-3 rounded-lg text-xs font-medium">
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button type="button" onClick={() => setEditing(false)} className="h-8 px-3 rounded-lg text-xs border border-[color:var(--border-subtle)]">
              Cancel
            </button>
          </div>
        </form>
      ) : !hasPlan ? (
        <p className="text-sm text-[color:var(--text-muted)]">
          No dates or budget yet. {fmtNum(plan.loggedHours)} h logged so far{plan.forecastFinish ? `, forecast to finish ${fmtDate(plan.forecastFinish, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}.
        </p>
      ) : (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 md:grid-cols-4 gap-3 text-[12px]">
            <div>
              <dt className="text-[color:var(--text-muted)]">Phase</dt>
              <dd className="font-medium mt-0.5">{plan.phase ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-[color:var(--text-muted)]">Start</dt>
              <dd className="font-medium mt-0.5">{fmtDate(plan.startDate, { day: 'numeric', month: 'short', year: 'numeric' })}</dd>
            </div>
            <div>
              <dt className="text-[color:var(--text-muted)]">Target end</dt>
              <dd className={`font-medium mt-0.5 ${plan.late ? 'text-red-500' : ''}`}>
                {fmtDate(plan.targetEndDate, { day: 'numeric', month: 'short', year: 'numeric' })}
                {plan.late && plan.daysLate ? ` · ${plan.daysLate} days late` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-[color:var(--text-muted)]">Forecast finish</dt>
              <dd className={`font-medium mt-0.5 ${(plan.forecastSlipDays ?? 0) > 0 ? 'text-amber-500' : ''}`}>
                {plan.forecastFinish ? fmtDate(plan.forecastFinish, { day: 'numeric', month: 'short', year: 'numeric' }) : plan.openIssues ? 'Not enough logged time' : 'Done'}
                {plan.forecastSlipDays != null && plan.forecastSlipDays > 0 ? ` · ${plan.forecastSlipDays} days after target` : ''}
              </dd>
            </div>
          </dl>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Burn
              label="Hours used"
              pct={plan.hoursBurnPct}
              detail={`${fmtNum(plan.loggedHours)} h logged${plan.budgetHours != null ? ` of ${fmtNum(plan.budgetHours)} h` : ', no hour budget'} · ${fmtNum(plan.remainingHours)} h remaining`}
            />
            {plan.costVisible ? (
              <Burn
                label="Budget spent"
                pct={plan.moneyBurnPct}
                detail={`${fmtMoney(plan.cost ?? 0, plan.budgetCurrency)} labour cost${plan.budgetAmount != null ? ` of ${fmtMoney(plan.budgetAmount, plan.budgetCurrency)}` : ', no money budget'}${plan.unratedHours ? ` · ${fmtNum(plan.unratedHours)} h without a cost rate` : ''}`}
              />
            ) : plan.budgetAmount != null ? (
              <div className="text-[12px]">
                <span className="text-[color:var(--text-muted)]">Money budget</span>
                <p className="font-medium mt-0.5">
                  {fmtMoney(plan.budgetAmount, plan.budgetCurrency)}
                  {plan.overBudget && plan.hoursBurnPct != null && plan.hoursBurnPct <= 100 ? ' · over budget' : ''}
                </p>
              </div>
            ) : null}
          </div>
          {plan.unestimatedOpen > 0 && (
            <p className="text-[11px] text-[color:var(--text-muted)]">{plan.unestimatedOpen} open issues have no estimate, so the remaining work and forecast leave them out.</p>
          )}
        </div>
      )}
      {plan.history.length > 0 && !editing && (
        <div className="mt-4 border-t border-[color:var(--border-subtle)] pt-3">
          <button type="button" className="text-[12px] text-[color:var(--accent)] hover:underline" onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? 'Hide changes' : `Show changes (${plan.history.length})`}
          </button>
          {showHistory && (
            <ul className="mt-2 space-y-2 text-[12px]">
              {plan.history.map((h, i) => (
                <li key={i}>
                  <span className="text-[color:var(--text-muted)]">
                    {fmtDate(h.at, { day: 'numeric', month: 'short', year: 'numeric' })} · {h.by?.name ?? 'Someone'}:
                  </span>{' '}
                  {h.changes.map((c) => `${FIELD_LABEL[c.field] ?? c.field} ${describe(c.field, c.from)} → ${describe(c.field, c.to)}`).join('; ')}
                  {h.reason && <span className="text-[color:var(--text-muted)]"> — “{h.reason}”</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
