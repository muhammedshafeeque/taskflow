import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { settlementsApi, type HrmsSettlement, type SettlementList, type SettlementRules } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { money, nameOf } from '../../components/moduleFormat';
import { fmtDate } from '../../components/crudFormat';
import { SETTLEMENT_TONE, netText, openHtml } from './settlementFormat';

/**
 * Full and final settlement for leavers (AUT-182). Once someone's last day has come, a payroll manager prepares the
 * statement from its sources, waives or adds lines, someone with the approve payroll right who did not prepare it
 * approves it, and it is paid and posted to the books. The person downloads the letter in Me.
 */

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

function Statement({ st }: { st: HrmsSettlement }) {
  const rows = (kind: 'earning' | 'deduction') => st.lines.filter((l) => l.kind === kind);
  const table = (kind: 'earning' | 'deduction', title: string, total: number) => (
    <div>
      <b className="text-sm">{title}</b>
      <table className="w-full text-sm mt-1">
        <tbody>
          {rows(kind).map((l) => (
            <tr key={l.key} className={`border-b border-[color:var(--border-subtle)] ${l.waived ? 'line-through text-[color:var(--text-muted)]' : ''}`}>
              <td className="py-1 pr-2">
                {l.name}
                {l.waived && <span className="ml-1 text-xs no-underline">(waived: {l.waiveReason})</span>}
              </td>
              <td className="py-1 text-right tabular-nums">{money(l.amount, st.currency)}</td>
            </tr>
          ))}
          {rows(kind).length === 0 && (
            <tr>
              <td className="py-1 text-[color:var(--text-muted)]">None</td>
            </tr>
          )}
          <tr>
            <th className="py-1 text-left">Total</th>
            <th className="py-1 text-right tabular-nums">{money(total, st.currency)}</th>
          </tr>
        </tbody>
      </table>
    </div>
  );
  return (
    <div className="space-y-3">
      <div className="grid gap-4 sm:grid-cols-2">
        {table('earning', 'Due to them', st.totals.earnings)}
        {table('deduction', 'Recovered', st.totals.deductions)}
      </div>
      <div className="rounded-xl bg-[color:var(--bg-page)] px-3 py-2 flex justify-between text-sm font-semibold">
        <span>{netText(st.totals.net)}</span>
        <span className="tabular-nums">{money(Math.abs(st.totals.net), st.currency)}</span>
      </div>
      {st.notes.length > 0 && (
        <ul className="text-xs text-[color:var(--text-muted)] list-disc pl-4">
          {st.notes.map((n, i) => (
            <li key={i}>
              {n.name}
              {n.amount ? `: ${money(n.amount, st.currency)}` : ''} ({n.detail})
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** HR → Final settlements. */
export function HrmsSettlements() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.hr.payroll.manage');
  const canApprove = canAny(user, 'taskflow.hr.payroll.approve');
  const [data, setData] = useState<SettlementList | null>(null);
  const [open, setOpen] = useState<HrmsSettlement | null>(null);
  const [rules, setRules] = useState<SettlementRules | null>(null);
  const [pay, setPay] = useState<{ method: string; reference: string; paidOn: string } | null>(null);
  const [added, setAdded] = useState<{ name: string; amount: string; kind: 'earning' | 'deduction' }>({ name: '', amount: '', kind: 'earning' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { reload } = useLoad(token, async (active) => {
    const r = await settlementsApi.list(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  const act = async (fn: () => Promise<{ success: boolean; data?: unknown; message?: string }>, keepOpen = true) => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.success) return void setError(r.message ?? 'Could not save');
    setError('');
    if (keepOpen && r.data && typeof r.data === 'object' && 'lines' in (r.data as object)) setOpen(r.data as HrmsSettlement);
    reload();
  };
  const view = async (id: string) => {
    if (!token) return;
    const r = await settlementsApi.get(id, token);
    if (r.success && r.data) {
      setError('');
      setOpen(r.data);
    }
  };
  const waive = (key: string) => {
    if (!token || !open) return;
    const already = open.waivers.find((w) => w.key === key);
    const reason = already ? null : window.prompt('Why is this line waived?');
    if (!already && !reason) return;
    const waivers = already ? open.waivers.filter((w) => w.key !== key) : [...open.waivers, { key, reason: reason! }];
    void act(() => settlementsApi.edit(open._id, { waivers }, token));
  };
  const addLine = () => {
    if (!token || !open || !added.name.trim() || !(Number(added.amount) > 0)) return setError('Give the added line a name and an amount');
    void act(() => settlementsApi.edit(open._id, { manualLines: [...open.manualLines, { name: added.name.trim(), amount: Number(added.amount), kind: added.kind }] }, token));
    setAdded({ name: '', amount: '', kind: 'earning' });
  };
  const preparedByMe = open && typeof open.preparedBy === 'object' && open.preparedBy?._id === user?.id;
  return (
    <SectionPage title="Final settlements" subtitle="Full and final settlement for people who have left: encashment, gratuity, claims and recoveries in one statement.">
      <div className="flex justify-end">
        {canManage && (
          <GhostButton
            onClick={async () => {
              const r = await settlementsApi.rules(token!);
              if (r.success && r.data) setRules(r.data);
            }}
          >
            Rules
          </GhostButton>
        )}
      </div>
      {!open && <ErrorLine text={error} />}
      {data && data.leavers.length > 0 && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4 space-y-2">
          <h2 className="text-sm font-semibold">To settle</h2>
          {data.leavers.map((l) => (
            <div key={l._id} className="flex items-center justify-between text-sm">
              <span>
                {l.name} <span className="text-xs text-[color:var(--text-muted)]">· last day {fmtDate(l.exitDate)}{l.exitReason ? ` · ${l.exitReason}` : ''}</span>
              </span>
              {canManage && (
                <PrimaryButton disabled={busy} onClick={() => void act(() => settlementsApi.prepare(l._id, token!))}>
                  Prepare
                </PrimaryButton>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
              <th className="px-3 py-2 font-medium">Number</th>
              <th className="px-3 py-2 font-medium">Employee</th>
              <th className="px-3 py-2 font-medium">Last day</th>
              <th className="px-3 py-2 font-medium text-right">Net</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {(data?.settlements ?? []).map((s) => (
              <tr key={s._id} className="border-b border-[color:var(--border-subtle)] last:border-0">
                <td className="px-3 py-2">{s.number}</td>
                <td className="px-3 py-2">{nameOf(s.employeeId, 'Employee')}</td>
                <td className="px-3 py-2">{fmtDate(s.lastWorkingDay)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(s.totals.net, s.currency)}</td>
                <td className="px-3 py-2">
                  <StatusPill label={s.status} tone={SETTLEMENT_TONE[s.status]} />
                </td>
                <td className="px-3 py-2 text-right">
                  <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void view(s._id)}>
                    Open
                  </button>
                </td>
              </tr>
            ))}
            {(data?.settlements ?? []).length === 0 && (
              <tr>
                <td className="px-3 py-3 text-[color:var(--text-muted)]" colSpan={6}>
                  No settlements yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {open && (
        <Modal
          title={`${open.number}: ${nameOf(open.employeeId, 'Employee')}`}
          onClose={() => {
            setOpen(null);
            setPay(null);
          }}
          footer={
            <>
              <GhostButton onClick={() => void settlementsApi.letter(open._id, token!).then((r) => r.success && r.data && openHtml(r.data.html))}>Letter</GhostButton>
              {canManage && (open.status === 'draft' || open.status === 'approved') && (
                <GhostButton
                  onClick={() => {
                    const reason = window.prompt('Why cancel this settlement?');
                    if (reason) void act(() => settlementsApi.cancel(open._id, reason, token!));
                  }}
                >
                  Cancel settlement
                </GhostButton>
              )}
              {canManage && open.status === 'draft' && (
                <GhostButton disabled={busy} onClick={() => void act(() => settlementsApi.prepare(typeof open.employeeId === 'object' ? open.employeeId._id : open.employeeId, token!))}>
                  Work out again
                </GhostButton>
              )}
              {canApprove && open.status === 'draft' && !preparedByMe && (
                <PrimaryButton disabled={busy} onClick={() => void act(() => settlementsApi.approve(open._id, token!))}>
                  Approve
                </PrimaryButton>
              )}
              {canManage && open.status === 'approved' && !pay && <PrimaryButton onClick={() => setPay({ method: 'bank_transfer', reference: '', paidOn: new Date().toISOString().slice(0, 10) })}>Record payment</PrimaryButton>}
            </>
          }
        >
          <ErrorLine text={error} />
          <p className="text-xs text-[color:var(--text-muted)]">
            Last day {fmtDate(open.lastWorkingDay)} · prepared by {nameOf(open.preparedBy, '—')}
            {open.approvedBy ? ` · approved by ${nameOf(open.approvedBy, '—')}` : ''}
            {open.status === 'draft' && preparedByMe ? ' · someone else with the approve payroll right approves it' : ''}
          </p>
          <Statement st={open} />
          {canManage && open.status === 'draft' && (
            <div className="space-y-2 border-t border-[color:var(--border-subtle)] pt-3">
              <p className="text-xs text-[color:var(--text-muted)]">Waive a worked-out line (for example an asset that was handed back), or add one (pay in lieu of notice, a bonus).</p>
              <div className="flex flex-wrap gap-2">
                {open.lines
                  .filter((l) => l.source !== 'manual' && l.source !== 'statutory')
                  .map((l) => (
                    <button key={l.key} type="button" className="text-xs rounded-full border border-[color:var(--border-subtle)] px-2 py-0.5" onClick={() => waive(l.key)}>
                      {l.waived ? 'Count again: ' : 'Waive: '}
                      {l.name}
                    </button>
                  ))}
              </div>
              <div className="grid grid-cols-[2fr_1fr_1fr_auto] gap-2 items-end">
                <Field label="Added line">
                  <TextInput value={added.name} onChange={(e) => setAdded({ ...added, name: e.target.value })} placeholder="Pay in lieu of notice" />
                </Field>
                <Field label="Amount">
                  <TextInput type="number" min={0} value={added.amount} onChange={(e) => setAdded({ ...added, amount: e.target.value })} />
                </Field>
                <Field label="Kind">
                  <Select value={added.kind} onChange={(e) => setAdded({ ...added, kind: e.target.value as 'earning' | 'deduction' })}>
                    <option value="earning">Due to them</option>
                    <option value="deduction">Recovered</option>
                  </Select>
                </Field>
                <GhostButton onClick={addLine}>Add</GhostButton>
              </div>
              {open.manualLines.length > 0 && (
                <GhostButton onClick={() => void act(() => settlementsApi.edit(open._id, { manualLines: [] }, token!))}>Remove added lines</GhostButton>
              )}
            </div>
          )}
          {pay && (
            <div className="grid grid-cols-3 gap-2 border-t border-[color:var(--border-subtle)] pt-3 items-end">
              <Field label="Paid by">
                <Select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>
                  <option value="bank_transfer">Bank transfer</option>
                  <option value="cash">Cash</option>
                  <option value="cheque">Cheque</option>
                  <option value="other">Other</option>
                </Select>
              </Field>
              <Field label="Reference">
                <TextInput value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
              </Field>
              <Field label="Paid on">
                <TextInput type="date" value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} />
              </Field>
              <PrimaryButton
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const r = await settlementsApi.pay(open._id, { method: pay.method, reference: pay.reference || undefined, paidOn: pay.paidOn }, token!);
                    if (r.success) setPay(null);
                    return r;
                  })
                }
              >
                Save payment
              </PrimaryButton>
            </div>
          )}
        </Modal>
      )}

      {rules && (
        <Modal
          title="Settlement rules"
          onClose={() => setRules(null)}
          footer={
            <>
              <GhostButton onClick={() => setRules(null)}>Cancel</GhostButton>
              <PrimaryButton
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  const r = await settlementsApi.saveRules(rules, token!);
                  setBusy(false);
                  if (!r.success) return setError(r.message ?? 'Could not save');
                  setRules(null);
                }}
              >
                Save
              </PrimaryButton>
            </>
          }
        >
          <ErrorLine text={error} />
          <p className="text-xs text-[color:var(--text-muted)]">Which leave types are paid out is set on each leave type (Encashable).</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Encashment pay">
              <Select value={rules.encashment.basis} onChange={(e) => setRules({ ...rules, encashment: { ...rules.encashment, basis: e.target.value as 'basic' | 'gross' } })}>
                <option value="basic">Basic</option>
                <option value="gross">Gross</option>
              </Select>
            </Field>
            <Field label="Days in a month">
              <TextInput type="number" min={1} value={rules.encashment.divisor} onChange={(e) => setRules({ ...rules, encashment: { ...rules.encashment, divisor: Number(e.target.value) } })} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rules.gratuity.enabled} onChange={(e) => setRules({ ...rules, gratuity: { ...rules.gratuity, enabled: e.target.checked } })} /> Pay gratuity or a service benefit
          </label>
          {rules.gratuity.enabled && (
            <div className="grid grid-cols-3 gap-3">
              {(
                [
                  ['minYears', 'Years before it is due'],
                  ['daysPerYear', 'Days of pay per year'],
                  ['divisor', 'Days in a month'],
                  ['roundUpMonths', 'Months that count as a year'],
                ] as const
              ).map(([k, label]) => (
                <Field key={k} label={label}>
                  <TextInput type="number" min={0} value={rules.gratuity[k]} onChange={(e) => setRules({ ...rules, gratuity: { ...rules.gratuity, [k]: Number(e.target.value) } })} />
                </Field>
              ))}
              <Field label="Pay">
                <Select value={rules.gratuity.basis} onChange={(e) => setRules({ ...rules, gratuity: { ...rules.gratuity, basis: e.target.value as 'basic' | 'gross' } })}>
                  <option value="basic">Basic</option>
                  <option value="gross">Gross</option>
                </Select>
              </Field>
              <Field label="Cap (empty: none)">
                <TextInput type="number" min={0} value={rules.gratuity.cap ?? ''} onChange={(e) => setRules({ ...rules, gratuity: { ...rules.gratuity, cap: e.target.value === '' ? null : Number(e.target.value) } })} />
              </Field>
            </div>
          )}
        </Modal>
      )}
    </SectionPage>
  );
}

/** Me → Payslips: my settlement once approved, with the letter. */
export function MySettlementCard() {
  const { token } = useAuth();
  const [st, setSt] = useState<HrmsSettlement | null>(null);
  useLoad(token, async (active) => {
    const r = await settlementsApi.mine(token!);
    if (active() && r.success) setSt(r.data ?? null);
  });
  if (!st) return null;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Full and final settlement</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            {st.number} · {netText(st.totals.net)} {money(Math.abs(st.totals.net), st.currency)} · {st.status === 'paid' ? 'paid' : 'approved, to be paid'}
          </p>
        </div>
        <GhostButton onClick={() => void settlementsApi.myLetter(token!).then((r) => r.success && r.data && openHtml(r.data.html))}>Download letter</GhostButton>
      </div>
    </div>
  );
}
