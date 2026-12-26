import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { api, downloadProtectedFile, hrmsApi, type ClosedPeriodAdjustment, type PayComponent, type PayrollAdjustment, type PayrollRun, type PayrollSettings, type Payslip, type OvertimeSettings } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, Select, SectionPage, StatusPill, TextInput } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import ApprovalStatusPanel from '../../components/ApprovalStatusPanel';
import { StatutoryReportModal, StatutoryRulesModal } from './StatutoryRules';
import { BankDetailsModal, BankFileModal, BankFormatsModal, MarkPaidModal } from './BankPayments';
import { payAccessOf } from '@shared/constants/payAccess';

const runTone = { draft: 'amber', finalized: 'blue', paid: 'green' } as const;
const OVERTIME_DEFAULTS: OvertimeSettings = { rate: 1.5, offDayRate: 2, basis: 'salary', hoursPerDay: 8, maxMinutesPerDay: 480, allowCompOff: true };

function currentPeriod(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function periodLabel(p: string) {
  const [y, m] = p.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString(undefined, { month: 'long', year: 'numeric' });
}

/** Monthly payroll: generate a draft, adjust, finalize, mark paid, print payslips. */
export function HrmsPayroll() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.hr.payroll.manage');
  // Finalizing is approving: someone with approve rights who did not prepare the run (AUT-43).
  const canApprove = user?.role === 'admin' || canAny(user, 'taskflow.hr.payroll.approve');
  const [runs, setRuns] = useState<PayrollRun[]>([]);
  const [run, setRun] = useState<PayrollRun | null>(null);
  const [period, setPeriod] = useState(currentPeriod());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Payslip | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [statutoryOpen, setStatutoryOpen] = useState<'rules' | 'report' | null>(null);
  const [bankOpen, setBankOpen] = useState<'details' | 'formats' | 'file' | 'paid' | null>(null);
  const pay = payAccessOf((p) => canAny(user, p));

  const loadRuns = useCallback(async () => {
    if (!token) return;
    const r = await hrmsApi.payrollRuns(token);
    if (r.success && r.data) {
      setRuns(r.data);
      if (!run && r.data[0]) {
        const full = await hrmsApi.payrollRun(r.data[0]._id, token);
        if (full.success && full.data) setRun(full.data);
      }
    }
  }, [token, run]);

  useEffect(() => {
    void loadRuns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function act(fn: () => Promise<{ success: boolean; data?: PayrollRun; message?: string }>) {
    setBusy(true);
    setError('');
    const r = await fn();
    setBusy(false);
    if (r.success && r.data) {
      setRun(r.data);
      void loadRuns();
    } else setError(r.message ?? 'Action failed');
  }

  async function openRun(id: string) {
    if (!token) return;
    const r = await hrmsApi.payrollRun(id, token);
    if (r.success && r.data) setRun(r.data);
  }

  async function printPayslip(employeeId: string) {
    if (!token || !run) return;
    const r = await hrmsApi.payslipHtml(run._id, employeeId, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not load payslip');
    const url = URL.createObjectURL(new Blob([r.data.html], { type: 'text/html' }));
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  if (!token) return null;
  const currency = run?.payslips?.[0]?.currency ?? 'USD';

  return (
    <SectionPage title="Payroll" subtitle="Monthly runs from each employee's CTC, salary components and loss-of-pay days.">
      <div className="flex flex-wrap items-end gap-3">
        {canManage && (
          <>
            <Field label="Month">
              <TextInput type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
            </Field>
            <PrimaryButton disabled={busy || !period} onClick={() => act(() => hrmsApi.generatePayrollRun(period, token))}>
              {runs.some((r) => r.period === period) ? 'Recalculate draft' : 'Generate draft'}
            </PrimaryButton>
            <GhostButton onClick={() => setSettingsOpen(true)}>Salary components</GhostButton>
          </>
        )}
        <GhostButton onClick={() => setStatutoryOpen('rules')}>Statutory rules</GhostButton>
        {run && <GhostButton onClick={() => setStatutoryOpen('report')}>Statutory report</GhostButton>}
        <GhostButton onClick={() => setBankOpen('details')}>Bank details</GhostButton>
        <GhostButton onClick={() => setBankOpen('formats')}>Bank file formats</GhostButton>
        {runs.length > 0 && (
          <Field label="Run">
            <Select value={run?._id ?? ''} onChange={(e) => openRun(e.target.value)}>
              {runs.map((r) => (
                <option key={r._id} value={r._id}>
                  {periodLabel(r.period)} · {r.status}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>
      {error && <p className="text-sm text-red-500">{error}</p>}

      {!run ? (
        <p className="text-sm text-[color:var(--text-muted)]">No payroll runs yet{canManage ? ' — pick a month and generate a draft.' : '.'}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-6 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-5 py-4">
            <div>
              <p className="text-xs text-[color:var(--text-muted)]">{periodLabel(run.period)}</p>
              <StatusPill label={run.status} tone={runTone[run.status]} />
            </div>
            {(run.totalsByCurrency?.length ? run.totalsByCurrency : [{ ...run.totals, currency: run.totals.currency ?? currency }]).map((t) => (
              <div key={t.currency} className="flex flex-wrap gap-6" data-testid="payroll-totals">
                <div><p className="text-xs text-[color:var(--text-muted)]">Gross</p><p className="text-xl font-bold">{money(t.gross, t.currency)}</p></div>
                <div><p className="text-xs text-[color:var(--text-muted)]">Deductions</p><p className="text-xl font-bold">{money(t.deductions, t.currency)}</p></div>
                <div><p className="text-xs text-[color:var(--text-muted)]">Net pay</p><p className="text-xl font-bold">{money(t.net, t.currency)}</p></div>
                {(t.employer ?? 0) > 0 && (
                  <div title="Employer statutory contributions: a company cost, not taken from pay">
                    <p className="text-xs text-[color:var(--text-muted)]">Employer contributions</p>
                    <p className="text-xl font-bold">{money(t.employer, t.currency)}</p>
                  </div>
                )}
              </div>
            ))}
            <div><p className="text-xs text-[color:var(--text-muted)]">Employees</p><p className="text-xl font-bold">{run.totalsByCurrency?.length ? run.totalsByCurrency.reduce((n, t) => n + t.employees, 0) : run.totals.employees}</p></div>
            {(canManage || canApprove) && (
              <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                {run.status === 'draft' && run.preparedBy === user?.id && (
                  <p className="text-xs text-[color:var(--text-muted)] max-w-xs text-right">You prepared this run. Someone else with the approve payroll permission approves and finalizes it.</p>
                )}
                {run.status === 'draft' && canApprove && run.preparedBy !== user?.id && (
                  <PrimaryButton disabled={busy} onClick={() => window.confirm('Approve and finalize this run? Payslips become read-only.') && act(() => hrmsApi.finalizePayrollRun(run._id, token))}>
                    Approve and finalize
                  </PrimaryButton>
                )}
                {run.status === 'draft' && !canApprove && run.preparedBy !== user?.id && (
                  <p className="text-xs text-[color:var(--text-muted)] max-w-xs text-right">Waiting for someone with the approve payroll permission to approve and finalize it.</p>
                )}
                {canManage && run.status !== 'draft' && (
                  <GhostButton disabled={busy} onClick={() => setBankOpen('file')}>
                    Bank file
                  </GhostButton>
                )}
                {run.status !== 'draft' && (
                  <GhostButton disabled={busy} onClick={() => void downloadProtectedFile(`/hrms/payroll/runs/${run._id}/payslips.zip`, token, `Payslips-${run.period}.zip`)}>
                    Download payslips
                  </GhostButton>
                )}
                {canManage && run.status === 'finalized' && (
                  <PrimaryButton disabled={busy} onClick={() => setBankOpen('paid')}>
                    Mark paid
                  </PrimaryButton>
                )}
              </div>
            )}
          </div>

          {run.status === 'paid' && run.payment && (
            <p className="text-xs text-[color:var(--text-muted)]" data-testid="payroll-payment">
              Paid{run.paidAt ? ` ${new Date(run.paidAt).toLocaleDateString()}` : ''}{' '}
              {run.payment.method === 'bank_file'
                ? `by bank file: ${run.payment.files.map((f) => `${f.fileName} (${f.employees}, ${money(f.total, f.currency)})`).join('; ')}`
                : 'another way, not by bank file'}
              {run.payment.note ? ` · ${run.payment.note}` : ''}
            </p>
          )}

          <ApprovalStatusPanel recordType="payroll" recordId={run._id} refreshKey={`${run.status}|${error}`} actionLabel="finalize it" />

          <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Employee</th>
                  <th className="text-right px-4 py-2.5 font-medium">LOP days</th>
                  <th className="text-right px-4 py-2.5 font-medium">Gross</th>
                  <th className="text-right px-4 py-2.5 font-medium">Deductions</th>
                  <th className="text-right px-4 py-2.5 font-medium">Net</th>
                  <th className="px-4 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {(run.payslips ?? []).map((p) => (
                  <tr key={p.employeeId} className="border-t border-[color:var(--border-subtle)]">
                    <td className="px-4 py-2.5">
                      <p className="font-medium">{p.name}</p>
                      <p className="text-[11px] text-[color:var(--text-muted)]">
                        {p.employeeCode} · {p.department || '—'}
                        {p.adjustments.length > 0 && ` · ${p.adjustments.length} adjustment${p.adjustments.length > 1 ? 's' : ''}`}
                        {(p.commissions ?? []).some((c) => c.paid) && ` · commission ${money((p.commissions ?? []).filter((c) => c.paid).reduce((s, c) => s + c.amount, 0), p.currency)}`}
                        {(p.commissions ?? []).some((c) => !c.paid) && ' · commission in another currency not included'}
                        {(p.statutory ?? []).length > 0 && ` · ${(p.statutory ?? []).map((l) => l.code).join(', ')}`}
                      </p>
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      {p.lopDays || '—'}
                      {p.daysNotEmployed ? <span className="block text-[11px] text-[color:var(--text-muted)]">+{p.daysNotEmployed} not employed</span> : null}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{money(p.gross, p.currency)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-[color:var(--text-muted)]">{money(p.totalDeductions, p.currency)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums font-medium">{money(p.net, p.currency)}</td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      {canManage && run.status === 'draft' && (
                        <button type="button" className="mr-3 text-xs text-[color:var(--accent)] hover:underline" onClick={() => setEditing(p)}>
                          Adjust
                        </button>
                      )}
                      <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => printPayslip(p.employeeId)}>
                        Payslip
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {editing && run && (
        <AdjustmentsModal
          slip={editing}
          onClose={() => setEditing(null)}
          onSave={(adj) =>
            act(() => hrmsApi.setPayslipAdjustments(run._id, editing.employeeId, adj, token)).then(() => setEditing(null))
          }
        />
      )}
      {settingsOpen && <SettingsModal token={token} onClose={() => setSettingsOpen(false)} />}
      {statutoryOpen === 'rules' && <StatutoryRulesModal canManage={canManage} onClose={() => setStatutoryOpen(null)} />}
      {statutoryOpen === 'report' && run && <StatutoryReportModal run={run} onClose={() => setStatutoryOpen(null)} />}
      {bankOpen === 'details' && <BankDetailsModal canEdit={pay.set} onClose={() => setBankOpen(null)} />}
      {bankOpen === 'formats' && <BankFormatsModal canManage={canManage} onClose={() => setBankOpen(null)} />}
      {bankOpen === 'file' && run && <BankFileModal run={run} canEditDetails={pay.set} onClose={() => setBankOpen(null)} />}
      {bankOpen === 'paid' && run && (
        <MarkPaidModal
          run={run}
          onClose={() => setBankOpen(null)}
          onPaid={(paid) => {
            setBankOpen(null);
            setRun(paid);
            void loadRuns();
          }}
        />
      )}
      <ClosedMonthChanges token={token} />
      <PayslipEmailSettings token={token} canManage={canManage} />
    </SectionPage>
  );
}

/** Changes made to months whose payroll was closed (AUT-179): what the next run will recover or pay. */
export function ClosedMonthChanges({ token }: { token: string }) {
  const [rows, setRows] = useState<ClosedPeriodAdjustment[]>([]);
  useEffect(() => {
    void hrmsApi.payrollAdjustments(token, 'pending').then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  if (!rows.length) return null;
  return (
    <div className="mt-6 rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2">
      <h3 className="text-sm font-medium">Changes to closed months</h3>
      <p className="text-xs text-[color:var(--text-muted)]">Leave or attendance changed after payroll was closed. The next draft run recovers or pays these.</p>
      <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
        {rows.map((a) => (
          <li key={a._id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <span>
              {typeof a.employeeId === 'string' ? a.employeeId : a.employeeId.name} · {periodLabel(a.period)} · {Math.abs(a.lopDays)} LOP {Math.abs(a.lopDays) === 1 ? 'day' : 'days'}{' '}
              {a.kind === 'recovery' ? 'to recover' : 'to refund'}
            </span>
            <span className={a.kind === 'recovery' ? 'text-rose-500' : 'text-emerald-600'}>
              {a.kind === 'recovery' ? '−' : '+'}
              {money(a.amount, a.currency)}
            </span>
            <span className="w-full text-xs text-[color:var(--text-muted)]">{a.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AdjustmentsModal({ slip, onClose, onSave }: { slip: Payslip; onClose: () => void; onSave: (a: PayrollAdjustment[]) => void }) {
  const [rows, setRows] = useState<PayrollAdjustment[]>(slip.adjustments.length ? slip.adjustments : [{ name: 'Bonus', amount: 0, kind: 'earning' }]);
  const patch = (i: number, p: Partial<PayrollAdjustment>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <Modal
      title={`Adjustments · ${slip.name}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={() => onSave(rows.filter((r) => r.amount > 0))}>Save & recalculate</PrimaryButton>
        </>
      }
    >
      <p className="text-xs text-[color:var(--text-muted)]">One-off lines for this month only — bonuses, reimbursements, advance recovery.</p>
      <div className="space-y-2">
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_auto_8rem_auto] gap-2">
            <TextInput value={r.name} onChange={(e) => patch(i, { name: e.target.value })} />
            <Select value={r.kind} onChange={(e) => patch(i, { kind: e.target.value as PayrollAdjustment['kind'] })}>
              <option value="earning">Earning</option>
              <option value="deduction">Deduction</option>
            </Select>
            <TextInput type="number" min={0} step="0.01" value={r.amount} onChange={(e) => patch(i, { amount: Number(e.target.value) })} />
            <GhostButton onClick={() => setRows((x) => x.filter((_, j) => j !== i))}>✕</GhostButton>
          </div>
        ))}
      </div>
      <GhostButton onClick={() => setRows((r) => [...r, { name: '', amount: 0, kind: 'earning' }])}>+ Add line</GhostButton>
    </Modal>
  );
}

function SettingsModal({ token, onClose }: { token: string; onClose: () => void }) {
  const [settings, setSettings] = useState<PayrollSettings | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    hrmsApi.payrollSettings(token).then((r) => r.success && r.data && setSettings(r.data));
  }, [token]);
  const patch = (i: number, p: Partial<PayComponent>) =>
    setSettings((s) => (s ? { ...s, components: s.components.map((c, j) => (j === i ? { ...c, ...p } : c)) } : s));
  const ot: OvertimeSettings = { ...OVERTIME_DEFAULTS, ...(settings?.overtime ?? {}) };
  const setOt = (p: Partial<OvertimeSettings>) => setSettings((s) => (s ? { ...s, overtime: { ...OVERTIME_DEFAULTS, ...(s.overtime ?? {}), ...p } } : s));

  async function save() {
    if (!settings) return;
    const r = await hrmsApi.updatePayrollSettings(settings, token);
    if (r.success) onClose();
    else setError(r.message ?? 'Save failed');
  }

  return (
    <Modal
      title="Salary components and overtime"
      wide
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={!settings}>Save</PrimaryButton>
        </>
      }
    >
      {!settings ? (
        <ModuleLoader size="block" label="Loading payroll settings…" />
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-[color:var(--text-muted)]">
            Applied to each employee&apos;s monthly CTC (annual ÷ 12). Anything not covered by earnings is paid as &quot;Other allowance&quot;. Name one earning
            &quot;Basic&quot; to use &quot;% of Basic&quot;. Recalculate draft runs after changing these.
          </p>
          {settings.components.map((c, i) => (
            <div key={i} className="grid grid-cols-[1fr_8rem_10rem_7rem_auto] gap-2">
              <TextInput value={c.name} onChange={(e) => patch(i, { name: e.target.value })} />
              <Select value={c.kind} onChange={(e) => patch(i, { kind: e.target.value as PayComponent['kind'] })}>
                <option value="earning">Earning</option>
                <option value="deduction">Deduction</option>
              </Select>
              <Select value={c.calc} onChange={(e) => patch(i, { calc: e.target.value as PayComponent['calc'] })}>
                <option value="percent_of_ctc">% of CTC</option>
                <option value="percent_of_basic">% of Basic</option>
                <option value="fixed">Fixed amount</option>
              </Select>
              <TextInput type="number" min={0} step="0.01" value={c.value} onChange={(e) => patch(i, { value: Number(e.target.value) })} />
              <GhostButton onClick={() => setSettings((s) => (s ? { ...s, components: s.components.filter((_, j) => j !== i) } : s))}>✕</GhostButton>
            </div>
          ))}
          <GhostButton
            onClick={() => setSettings((s) => (s ? { ...s, components: [...s.components, { name: '', kind: 'deduction', calc: 'percent_of_basic', value: 12 }] } : s))}
          >
            + Add component
          </GhostButton>
          <Field label="Working days per month (for loss-of-pay)">
            <TextInput
              type="number"
              min={1}
              max={31}
              value={settings.workingDaysPerMonth}
              onChange={(e) => setSettings({ ...settings, workingDaysPerMonth: Number(e.target.value) })}
            />
          </Field>
          <div className="space-y-3 border-t border-[color:var(--border-subtle)] pt-3">
            <p className="text-sm font-semibold">Overtime</p>
            <p className="text-xs text-[color:var(--text-muted)]">Approved overtime is paid in the next draft run: hours × hourly pay × rate.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Rate on working days (×)">
                <TextInput type="number" min={0} max={10} step={0.25} value={ot.rate} onChange={(e) => setOt({ rate: Number(e.target.value) })} />
              </Field>
              <Field label="Rate on days off and holidays (×)">
                <TextInput type="number" min={0} max={10} step={0.25} value={ot.offDayRate} onChange={(e) => setOt({ offDayRate: Number(e.target.value) })} />
              </Field>
              <Field label="Hourly pay from">
                <Select value={ot.basis} onChange={(e) => setOt({ basis: e.target.value as 'salary' | 'hourly_cost' })}>
                  <option value="salary">Salary (monthly CTC ÷ working days ÷ hours per day)</option>
                  <option value="hourly_cost">Hourly cost rate (salary if none set)</option>
                </Select>
              </Field>
              <Field label="Hours per working day">
                <TextInput type="number" min={1} max={24} value={ot.hoursPerDay} onChange={(e) => setOt({ hoursPerDay: Number(e.target.value) })} />
              </Field>
              <Field label="Most overtime per day (hours)">
                <TextInput type="number" min={0.25} max={24} step={0.25} value={ot.maxMinutesPerDay / 60} onChange={(e) => setOt({ maxMinutesPerDay: Math.round(Number(e.target.value) * 60) })} />
              </Field>
              <label className="flex items-center gap-2 text-sm pt-5">
                <input type="checkbox" checked={ot.allowCompOff} onChange={(e) => setOt({ allowCompOff: e.target.checked })} /> People may take comp-off instead of pay
              </label>
            </div>
          </div>
          {error && <p className="text-sm text-red-500">{error}</p>}
        </div>
      )}
    </Modal>
  );
}

type PayslipSettings = { emailPayslips: boolean; passwordRule: string; leaverLinkDays: number; rules: Array<{ id: string; text: string }> };

/** AUT-189: email payslips when a run is paid, locked with a password the workspace chooses how to make. */
export function PayslipEmailSettings({ token, canManage }: { token: string; canManage: boolean }) {
  const [s, setS] = useState<PayslipSettings | null>(null);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    api.get<PayslipSettings>('/hrms/payroll/payslip-settings', token).then((r) => r.success && r.data && setS(r.data));
  }, [token]);
  if (!s) return null;
  const save = async (patch: Partial<PayslipSettings>) => {
    const r = await api.put<PayslipSettings>('/hrms/payroll/payslip-settings', patch, token);
    if (r.success && r.data) {
      setS(r.data);
      setMsg('Saved');
    } else setMsg(r.message ?? 'Could not save');
  };
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-2 text-[13px]">
      <h2 className="text-sm font-semibold">Payslip emails</h2>
      <p className="text-xs text-[color:var(--text-muted)]">Marking a run paid always tells everyone on it in the app. With emails on, each person also gets their payslip as a locked PDF; the email never shows the amounts. People who have left get a download link instead of the app.</p>
      <label className="flex items-center gap-2"><input type="checkbox" disabled={!canManage} checked={s.emailPayslips} onChange={(e) => void save({ emailPayslips: e.target.checked })} /> Email payslips when a run is paid</label>
      <label className="block">PDF password
        <select className="ml-2 h-8 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2" disabled={!canManage} value={s.passwordRule} onChange={(e) => void save({ passwordRule: e.target.value })}>
          {s.rules.map((r) => <option key={r.id} value={r.id}>{r.text}</option>)}
        </select>
      </label>
      <label className="block">Leaver link works for
        <input type="number" min={1} max={365} className="mx-2 h-8 w-20 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2" disabled={!canManage} defaultValue={s.leaverLinkDays} onBlur={(e) => void save({ leaverLinkDays: Number(e.target.value) })} />
        days
      </label>
      {msg && <p className="text-xs text-[color:var(--text-muted)]">{msg}</p>}
    </div>
  );
}
