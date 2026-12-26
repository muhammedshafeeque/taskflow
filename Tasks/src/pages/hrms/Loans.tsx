import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { hrmsApi, loansApi, type HrmsEmployee, type HrmsLoan, type LoanPolicy, type MyLoans } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { money, nameOf } from '../../components/moduleFormat';
import { PersonSelect, toPeople } from '../../components/people';
import { LOAN_STATUS_TEXT, LOAN_TONE, PAYOUT_TEXT, recoveredText, requestProblem, termsText } from './loanFormat';

/**
 * Salary advances and employee loans (AUT-187). People ask in Me → Payslips, someone who approves payroll (and is not
 * them) decides, HR records the payout, and each payroll takes back the instalment until it is repaid.
 */

type Draft = { employeeId: string; kind: 'advance' | 'loan'; amount: string; instalments: string; reason: string };
const blank = (): Draft => ({ employeeId: '', kind: 'advance', amount: '', instalments: '1', reason: '' });

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

function RequestModal({
  draft,
  setDraft,
  error,
  busy,
  onSubmit,
  employees,
  limits,
}: {
  draft: Draft;
  setDraft: (d: Draft | null) => void;
  error: string;
  busy: boolean;
  onSubmit: () => void;
  employees?: HrmsEmployee[];
  limits?: MyLoans['policy'];
}) {
  return (
    <Modal
      title="Ask for an advance or a loan"
      onClose={() => setDraft(null)}
      footer={
        <>
          <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={onSubmit} disabled={busy}>
            {busy ? 'Sending…' : 'Send for approval'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      {limits && (
        <p className="text-xs text-[color:var(--text-muted)]">
          You can ask for up to {money(limits.available, limits.currency)} ({limits.monthsOfPay} month{limits.monthsOfPay === 1 ? '' : 's'} of net pay, less what you already owe), over at most {limits.maxInstalments} instalments.
          {limits.interestRate > 0 && ` Loans carry ${limits.interestRate}% interest a year; advances carry none.`}
        </p>
      )}
      {employees && (
        <Field label="Employee">
          <PersonSelect value={draft.employeeId} onChange={(v) => setDraft({ ...draft, employeeId: v })} people={toPeople(employees.filter((e) => e.status !== 'terminated'))} placeholder="Search employee…" aria-label="Employee" />
        </Field>
      )}
      <div className="grid grid-cols-3 gap-3">
        <Field label="Kind">
          <Select aria-label="Kind" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as Draft['kind'] })}>
            <option value="advance">Salary advance</option>
            <option value="loan">Loan</option>
          </Select>
        </Field>
        <Field label="Amount">
          <TextInput aria-label="Amount" type="number" min={0} value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: e.target.value })} />
        </Field>
        <Field label="Instalments">
          <TextInput aria-label="Instalments" type="number" min={1} value={draft.instalments} onChange={(e) => setDraft({ ...draft, instalments: e.target.value })} />
        </Field>
      </div>
      <Field label="What is it for?">
        <TextArea rows={2} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
      </Field>
    </Modal>
  );
}

function LoanTable({ list, hr, actions }: { list: HrmsLoan[]; hr: boolean; actions: (l: HrmsLoan) => React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
            <th className="px-3 py-2 font-medium">Number</th>
            {hr && <th className="px-3 py-2 font-medium">Employee</th>}
            <th className="px-3 py-2 font-medium text-right">Amount</th>
            <th className="px-3 py-2 font-medium">Terms</th>
            <th className="px-3 py-2 font-medium text-right">Balance</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {list.map((l) => (
            <tr key={l._id} className="border-b border-[color:var(--border-subtle)] last:border-0 align-top">
              <td className="px-3 py-2 whitespace-nowrap">
                {l.number}
                <div className="text-xs text-[color:var(--text-muted)]">{l.kind === 'loan' ? 'Loan' : 'Advance'}</div>
              </td>
              {hr && <td className="px-3 py-2">{nameOf(l.employeeId, 'Employee')}</td>}
              <td className="px-3 py-2 text-right tabular-nums">{money(l.amount, l.currency)}</td>
              <td className="px-3 py-2 text-[color:var(--text-muted)] max-w-[300px]">
                {termsText(l)}
                <div className="text-xs">{l.reason}</div>
                {l.status === 'active' || l.status === 'closed' ? <div className="text-xs">{recoveredText(l)}</div> : null}
                {l.recoveryPaused && <div className="text-xs text-amber-600">Recovery paused</div>}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{l.status === 'active' || l.status === 'closed' ? money(l.balance, l.currency) : '—'}</td>
              <td className="px-3 py-2">
                <StatusPill label={LOAN_STATUS_TEXT[l.status]} tone={LOAN_TONE[l.status]} />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">{actions(l)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Me → Payslips: my advances and loans. */
export function MyLoansCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyLoans | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await loansApi.mine(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  if (!data) return null;
  const submit = async () => {
    if (!token || !draft) return;
    const problem = requestProblem(draft, { instalments: data.policy.maxInstalments, available: data.policy.available });
    if (problem) return setError(problem);
    setBusy('new');
    const r = await loansApi.requestMine({ kind: draft.kind, amount: Number(draft.amount), instalments: Number(draft.instalments), reason: draft.reason.trim() }, token);
    setBusy('');
    if (!r.success) return setError(r.message ?? 'Could not send the request');
    setDraft(null);
    reload();
  };
  const cancel = async (l: HrmsLoan) => {
    if (!token) return;
    setBusy(l._id);
    const r = await loansApi.cancelMine(l._id, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not cancel'));
    reload();
  };
  const canAsk = data.policy.enabled && !data.policy.onProbation;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Advances and loans</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            {!data.policy.enabled
              ? 'Advances and loans are turned off.'
              : data.policy.onProbation
                ? 'You can ask once your probation is over.'
                : `Paid back from your salary, an instalment each month. You can ask for up to ${money(data.policy.available, data.policy.currency)} now.`}
          </p>
        </div>
        {canAsk && (
          <PrimaryButton
            onClick={() => {
              setError('');
              setDraft(blank());
            }}
          >
            Ask for one
          </PrimaryButton>
        )}
      </div>
      {!draft && <ErrorLine text={error} />}
      {data.loans.length > 0 && (
        <LoanTable
          list={data.loans}
          hr={false}
          actions={(l) =>
            l.status === 'pending' ? (
              <button type="button" disabled={busy === l._id} onClick={() => void cancel(l)} className="text-xs text-rose-500 hover:underline">
                Cancel
              </button>
            ) : null
          }
        />
      )}
      {draft && <RequestModal draft={draft} setDraft={setDraft} error={error} busy={busy === 'new'} onSubmit={submit} limits={data.policy} />}
    </div>
  );
}

type Dialog =
  | { kind: 'approve'; loan: HrmsLoan; instalments: string; interestRate: string; note: string }
  | { kind: 'reject'; loan: HrmsLoan; note: string }
  | { kind: 'payout'; loan: HrmsLoan; method: string; reference: string; paidOn: string; startPeriod: string }
  | { kind: 'recovery'; loan: HrmsLoan; paused: boolean; instalmentAmount: string; startPeriod: string; reason: string }
  | { kind: 'policy'; policy: LoanPolicy };

/** HR → Advances & loans: everyone HR can reach; decide, pay out and change recovery. */
export function HrmsLoans() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.hr.payroll.manage');
  const canApprove = canAny(user, 'taskflow.hr.payroll.approve');
  const [list, setList] = useState<HrmsLoan[]>([]);
  const [employees, setEmployees] = useState<HrmsEmployee[]>([]);
  const [status, setStatus] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { reload } = useLoad(token ? `${token}|${status}` : null, async (active) => {
    const [r, e] = await Promise.all([loansApi.list(token!, status ? { status } : undefined), canManage ? hrmsApi.listEmployees(token!) : Promise.resolve(null)]);
    if (!active()) return;
    if (r.success && r.data) setList(r.data);
    if (e?.success && e.data) setEmployees(e.data);
  });
  const run = async (fn: () => Promise<{ success: boolean; message?: string }>) => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save'), false;
    setError('');
    setDialog(null);
    setDraft(null);
    reload();
    return true;
  };
  const submitRequest = () => {
    if (!token || !draft) return;
    if (!draft.employeeId) return setError('Choose an employee');
    const problem = requestProblem(draft);
    if (problem) return setError(problem);
    void run(() => loansApi.request({ employeeId: draft.employeeId, kind: draft.kind, amount: Number(draft.amount), instalments: Number(draft.instalments), reason: draft.reason.trim() }, token));
  };
  const openPolicy = async () => {
    if (!token) return;
    const r = await hrmsApi.payrollSettings(token);
    if (r.success && r.data?.loans) setDialog({ kind: 'policy', policy: r.data.loans });
  };
  const save = () => {
    if (!token || !dialog) return;
    const id = 'loan' in dialog ? dialog.loan._id : '';
    if (dialog.kind === 'approve') {
      void run(() => loansApi.decide(id, { status: 'approved', instalments: Number(dialog.instalments), interestRate: Number(dialog.interestRate), note: dialog.note || undefined }, token));
    } else if (dialog.kind === 'reject') {
      void run(() => loansApi.decide(id, { status: 'rejected', note: dialog.note || undefined }, token));
    } else if (dialog.kind === 'payout') {
      void run(() => loansApi.payout(id, { method: dialog.method, reference: dialog.reference || undefined, paidOn: dialog.paidOn || undefined, startPeriod: dialog.startPeriod || undefined }, token));
    } else if (dialog.kind === 'recovery') {
      void run(() => loansApi.recovery(id, { paused: dialog.paused, instalmentAmount: dialog.instalmentAmount ? Number(dialog.instalmentAmount) : undefined, startPeriod: dialog.startPeriod || undefined, reason: dialog.reason }, token));
    } else {
      void run(() => hrmsApi.updatePayrollSettings({ loans: dialog.policy }, token));
    }
  };
  const link = (label: string, onClick: () => void, cls = 'text-[color:var(--accent)]') => (
    <button key={label} type="button" onClick={onClick} className={`text-xs hover:underline mr-3 last:mr-0 ${cls}`}>
      {label}
    </button>
  );
  const actions = (l: HrmsLoan) => [
    ...(l.status === 'pending' && canApprove
      ? [
          link('Approve', () => setDialog({ kind: 'approve', loan: l, instalments: String(l.instalments), interestRate: String(l.interestRate), note: '' }), 'text-emerald-600'),
          link('Reject', () => setDialog({ kind: 'reject', loan: l, note: '' }), 'text-rose-500'),
        ]
      : []),
    ...(l.status === 'approved' && canManage
      ? [link('Record payout', () => setDialog({ kind: 'payout', loan: l, method: 'bank_transfer', reference: '', paidOn: new Date().toISOString().slice(0, 10), startPeriod: '' }))]
      : []),
    ...((l.status === 'pending' || l.status === 'approved') && canManage
      ? [link('Cancel', () => window.confirm(`Cancel ${l.number}?`) && void run(() => loansApi.decide(l._id, { status: 'cancelled' }, token!)), 'text-rose-500')]
      : []),
    ...(l.status === 'active' && canManage
      ? [link('Change recovery', () => setDialog({ kind: 'recovery', loan: l, paused: l.recoveryPaused, instalmentAmount: String(l.instalmentAmount), startPeriod: l.startPeriod ?? '', reason: '' }))]
      : []),
  ];
  const outstanding = list.filter((l) => l.status === 'active');
  const set = (patch: Record<string, unknown>) => setDialog((d) => (d ? ({ ...d, ...patch } as Dialog) : d));
  return (
    <SectionPage title="Advances & loans" subtitle="Salary advances and employee loans: approved by someone else, paid out, and taken back by payroll each month.">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <p className="text-xs text-[color:var(--text-muted)]">{outstanding.length ? `${outstanding.length} being recovered.` : 'Nothing being recovered.'}</p>
        <div className="flex items-end gap-2">
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
              <option value="">All</option>
              {(['pending', 'approved', 'active', 'closed', 'rejected', 'cancelled'] as const).map((s) => (
                <option key={s} value={s}>
                  {LOAN_STATUS_TEXT[s]}
                </option>
              ))}
            </Select>
          </Field>
          {canManage && <GhostButton onClick={() => void openPolicy()}>Policy</GhostButton>}
          {canManage && (
            <GhostButton
              onClick={() => {
                setError('');
                setDraft(blank());
              }}
            >
              + Ask for someone
            </GhostButton>
          )}
        </div>
      </div>
      {!draft && !dialog && <ErrorLine text={error} />}
      {list.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No advances or loans{status ? ` here` : ''}.</p>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
          <LoanTable list={list} hr actions={actions} />
        </div>
      )}
      {draft && <RequestModal draft={draft} setDraft={setDraft} error={error} busy={busy} onSubmit={submitRequest} employees={employees} />}
      {dialog && (
        <Modal
          title={
            dialog.kind === 'policy'
              ? 'Advance and loan policy'
              : dialog.kind === 'approve'
                ? `Approve ${dialog.loan.number}`
                : dialog.kind === 'reject'
                  ? `Reject ${dialog.loan.number}`
                  : dialog.kind === 'payout'
                    ? `Record the payout of ${dialog.loan.number}`
                    : `Change the recovery of ${dialog.loan.number}`
          }
          onClose={() => setDialog(null)}
          footer={
            <>
              <GhostButton onClick={() => setDialog(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={save} disabled={busy}>
                {busy ? 'Saving…' : 'Save'}
              </PrimaryButton>
            </>
          }
        >
          <ErrorLine text={error} />
          {dialog.kind === 'approve' && (
            <>
              <p className="text-xs text-[color:var(--text-muted)]">
                {nameOf(dialog.loan.employeeId)} asked for {money(dialog.loan.amount, dialog.loan.currency)}: {dialog.loan.reason}. You can agree to other terms.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Instalments">
                  <TextInput aria-label="Instalments" type="number" min={1} value={dialog.instalments} onChange={(e) => set({ instalments: e.target.value })} />
                </Field>
                <Field label="Interest, % a year">
                  <TextInput aria-label="Interest" type="number" min={0} value={dialog.interestRate} onChange={(e) => set({ interestRate: e.target.value })} />
                </Field>
              </div>
              <Field label="Note (optional)">
                <TextInput value={dialog.note} onChange={(e) => set({ note: e.target.value })} />
              </Field>
            </>
          )}
          {dialog.kind === 'reject' && (
            <Field label="Why (shown to them)">
              <TextArea rows={2} value={dialog.note} onChange={(e) => set({ note: e.target.value })} />
            </Field>
          )}
          {dialog.kind === 'payout' && (
            <>
              <p className="text-xs text-[color:var(--text-muted)]">Recording the payout posts it to the books as an employee advance. Recovery starts the month after it was paid unless you choose a month.</p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Paid by">
                  <Select aria-label="Paid by" value={dialog.method} onChange={(e) => set({ method: e.target.value })}>
                    {Object.entries(PAYOUT_TEXT).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Reference">
                  <TextInput value={dialog.reference} onChange={(e) => set({ reference: e.target.value })} placeholder="Bank reference, cheque number…" />
                </Field>
                <Field label="Paid on">
                  <TextInput type="date" value={dialog.paidOn} onChange={(e) => set({ paidOn: e.target.value })} />
                </Field>
                <Field label="First recovery month">
                  <TextInput type="month" value={dialog.startPeriod} onChange={(e) => set({ startPeriod: e.target.value })} />
                </Field>
              </div>
            </>
          )}
          {dialog.kind === 'recovery' && (
            <>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={dialog.paused} onChange={(e) => set({ paused: e.target.checked })} /> Pause recovery
              </label>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Instalment">
                  <TextInput type="number" min={0} value={dialog.instalmentAmount} onChange={(e) => set({ instalmentAmount: e.target.value })} />
                </Field>
                <Field label="From month">
                  <TextInput type="month" value={dialog.startPeriod} onChange={(e) => set({ startPeriod: e.target.value })} />
                </Field>
              </div>
              <Field label="Reason">
                <TextArea rows={2} value={dialog.reason} onChange={(e) => set({ reason: e.target.value })} />
              </Field>
              {dialog.loan.changes.length > 0 && (
                <ul className="text-xs text-[color:var(--text-muted)] list-disc pl-4">
                  {dialog.loan.changes.map((c, i) => (
                    <li key={i}>
                      {new Date(c.at).toLocaleDateString()}: {c.what} ({c.reason})
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {dialog.kind === 'policy' && (
            <>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={dialog.policy.enabled} onChange={(e) => set({ policy: { ...dialog.policy, enabled: e.target.checked } })} /> People can ask for advances and loans
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={dialog.policy.afterProbationOnly} onChange={(e) => set({ policy: { ...dialog.policy, afterProbationOnly: e.target.checked } })} /> Only after probation
              </label>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Most instalments">
                  <TextInput type="number" min={1} value={dialog.policy.maxInstalments} onChange={(e) => set({ policy: { ...dialog.policy, maxInstalments: Number(e.target.value) } })} />
                </Field>
                <Field label="Loan interest, % a year">
                  <TextInput type="number" min={0} value={dialog.policy.interestRate} onChange={(e) => set({ policy: { ...dialog.policy, interestRate: Number(e.target.value) } })} />
                </Field>
              </div>
              <p className="text-xs text-[color:var(--text-muted)]">Most anyone may owe, in months of net pay. Leave the level empty for everyone else.</p>
              {dialog.policy.limits.map((l, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2 items-end">
                  <Field label="Level">
                    <TextInput value={l.level} onChange={(e) => set({ policy: { ...dialog.policy, limits: dialog.policy.limits.map((x, j) => (j === i ? { ...x, level: e.target.value } : x)) } })} />
                  </Field>
                  <Field label="Months of net pay">
                    <TextInput type="number" min={0} value={l.maxMonthsOfPay} onChange={(e) => set({ policy: { ...dialog.policy, limits: dialog.policy.limits.map((x, j) => (j === i ? { ...x, maxMonthsOfPay: Number(e.target.value) } : x)) } })} />
                  </Field>
                  <GhostButton onClick={() => set({ policy: { ...dialog.policy, limits: dialog.policy.limits.filter((_, j) => j !== i) } })}>Remove</GhostButton>
                </div>
              ))}
              <GhostButton onClick={() => set({ policy: { ...dialog.policy, limits: [...dialog.policy.limits, { level: '', maxMonthsOfPay: 1 }] } })}>+ Add a limit</GhostButton>
            </>
          )}
        </Modal>
      )}
    </SectionPage>
  );
}
