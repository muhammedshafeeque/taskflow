import { useEffect, useState } from 'react';
import {
  contractsApi,
  type ContractObligation,
  type ContractObligationInput,
  type ContractObligations,
  type ContractSlaCreditRule,
  type ContractSlaReport,
  type CrmContract,
} from '../../lib/api';

/**
 * What each side promised under the contract, with due dates and their state, and the SLA credits: the rules,
 * the monthly SLA report and the credits recorded from it, given on the next invoice, as a credit note, or
 * waived (AUT-143).
 */

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
const field = 'rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-2 py-1.5 text-sm';

const STATE: Record<string, { text: string; tone: string }> = {
  upcoming: { text: 'Upcoming', tone: 'text-[color:var(--text-muted)]' },
  due_soon: { text: 'Due soon', tone: 'text-amber-500' },
  missed: { text: 'Missed', tone: 'text-rose-500' },
  done: { text: 'Done', tone: 'text-emerald-600' },
  cancelled: { text: 'Dropped', tone: 'text-[color:var(--text-muted)]' },
};
const REPEAT: Record<string, string> = { once: 'Once', monthly: 'Monthly', quarterly: 'Quarterly', annual: 'Yearly' };
const PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
const BREACH: Record<string, string> = { first_response: 'First response', resolution: 'Resolution' };

function day(v?: string | null): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { timeZone: 'UTC' });
}

function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency} ${n.toFixed(2)}`;
  }
}

function lastMonth(): string {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const toInput = (o: ContractObligation): ContractObligationInput => ({
  _id: o._id,
  title: o.title,
  party: o.party,
  kind: o.kind,
  recurrence: o.recurrence,
  dueDate: o.dueDate.slice(0, 10),
  ownerId: o.ownerId,
  evidenceUrl: o.evidenceUrl,
  ...(o.status === 'cancelled' ? { status: 'cancelled' as const } : {}),
});

type NewObligation = { title: string; party: 'us' | 'customer'; recurrence: ContractObligationInput['recurrence']; dueDate: string; statusReport: boolean };
const blank = (): NewObligation => ({ title: '', party: 'us', recurrence: 'once', dueDate: '', statusReport: false });

export function ContractObligationsPanel({ contract, token, canManage }: { contract: CrmContract; token: string; canManage: boolean }) {
  const [data, setData] = useState<ContractObligations | null>(null);
  const [draft, setDraft] = useState<NewObligation>(blank());
  const [adding, setAdding] = useState(false);
  const [rules, setRules] = useState<ContractSlaCreditRule[]>([]);
  const [cap, setCap] = useState('');
  const [fee, setFee] = useState('');
  const [sloCredit, setSloCredit] = useState('');
  const [editingRules, setEditingRules] = useState(false);
  const [month, setMonth] = useState(lastMonth());
  const [report, setReport] = useState<ContractSlaReport | null>(null);
  const [waiving, setWaiving] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [creditInvoice, setCreditInvoice] = useState('');
  const [error, setError] = useState('');
  // Every sent invoice of the contract, not only the ones its billing schedule made (AUT-303).
  const sentInvoices: Array<{ _id: string; number: string }> =
    data?.invoices ??
    (contract.billing?.rows ?? [])
      .map((r) => r.invoice)
      .filter((i): i is NonNullable<typeof i> => Boolean(i && i.status !== 'draft' && i.status !== 'void'));

  function take(r: { success: boolean; data?: ContractObligations; message?: string }) {
    if (r.success && r.data) {
      setData(r.data);
      setRules(r.data.slaCreditRules);
      setCap(r.data.slaCreditCapPercent != null ? String(r.data.slaCreditCapPercent) : '');
      setFee(r.data.slaMonthlyFee != null ? String(r.data.slaMonthlyFee) : '');
      setSloCredit(r.data.sloCreditPercent != null ? String(r.data.sloCreditPercent) : '');
      setError('');
      return true;
    }
    setError(r.message ?? 'Something went wrong');
    return false;
  }

  useEffect(() => {
    let active = true;
    void contractsApi.obligations(contract._id, token).then((r) => active && take(r));
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract._id, token]);

  useEffect(() => {
    let active = true;
    void contractsApi.slaReport(contract._id, month, token).then((r) => {
      if (active) setReport(r.success && r.data ? r.data : null);
    });
    return () => {
      active = false;
    };
  }, [contract._id, month, token, data?.slaCredits.length]);

  if (!data) return null;
  const obligations = data.obligations;

  async function save(list: ContractObligationInput[]) {
    return take(await contractsApi.setObligations(contract._id, list, token));
  }

  async function add() {
    const ok = await save([
      ...obligations.map(toInput),
      { title: draft.title.trim(), party: draft.party, recurrence: draft.recurrence, dueDate: draft.dueDate, kind: draft.statusReport ? 'status_report' : 'other' },
    ]);
    if (ok) {
      setDraft(blank());
      setAdding(false);
    }
  }

  async function saveRules() {
    const ok = take(
      await contractsApi.setSlaCreditRules(
        contract._id,
        {
          rules,
          slaCreditCapPercent: cap.trim() === '' ? null : Number(cap),
          slaMonthlyFee: fee.trim() === '' ? null : Number(fee),
          sloCreditPercent: sloCredit.trim() === '' ? null : Number(sloCredit),
        },
        token
      )
    );
    if (ok) setEditingRules(false);
  }

  const credit = report?.credit ? data.slaCredits.find((c) => c._id === report.credit!._id) ?? report.credit : null;

  return (
    <section className={box} aria-label="Obligations and SLA credits">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Obligations</h2>
        {canManage && !adding && (
          <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setAdding(true)}>
            Add obligation
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      {obligations.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No obligations yet. Add the reports, reviews and deliveries each side promised.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm" aria-label="Obligations list">
          {obligations.map((o) => (
            <li key={o._id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div>
                <span className="font-medium">{o.title}</span>
                {o.kind === 'offboarding' && <span className="ml-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">Offboarding</span>}
                <span className="text-[color:var(--text-muted)]">
                  {' '}
                  · {o.party === 'us' ? 'we owe' : 'the customer owes'} · {REPEAT[o.recurrence]} · due {day(o.dueDate)}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span className={`text-xs font-medium ${STATE[o.state].tone}`}>{STATE[o.state].text}</span>
                {canManage && o.status === 'open' && (
                  <>
                    <button
                      type="button"
                      className="text-xs text-[color:var(--accent)] hover:underline"
                      onClick={async () => take(await contractsApi.obligationDone(contract._id, o._id, {}, token))}
                    >
                      Mark done
                    </button>
                    <button
                      type="button"
                      className="text-xs text-[color:var(--text-muted)] hover:underline"
                      onClick={() => void save(obligations.map((x) => (x._id === o._id ? { ...toInput(x), status: 'cancelled' as const } : toInput(x))))}
                    >
                      Drop
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <div className="grid gap-2 sm:grid-cols-2">
          <input className={field} placeholder="What was promised" aria-label="Obligation title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
          <input className={field} type="date" aria-label="Due date" value={draft.dueDate} onChange={(e) => setDraft({ ...draft, dueDate: e.target.value })} />
          <select className={field} aria-label="Who owes it" value={draft.party} onChange={(e) => setDraft({ ...draft, party: e.target.value as 'us' | 'customer', statusReport: false })}>
            <option value="us">We owe it</option>
            <option value="customer">The customer owes it</option>
          </select>
          <select className={field} aria-label="Repeats" value={draft.recurrence} onChange={(e) => setDraft({ ...draft, recurrence: e.target.value as NewObligation['recurrence'] })}>
            {Object.entries(REPEAT).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          {draft.party === 'us' && (
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input type="checkbox" checked={draft.statusReport} onChange={(e) => setDraft({ ...draft, statusReport: e.target.checked })} />
              Ticked off when a status report is published for the contract's project
            </label>
          )}
          <div className="flex gap-2 sm:col-span-2">
            <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={!draft.title.trim() || !draft.dueDate} onClick={() => void add()}>
              Save
            </button>
            <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="space-y-2 border-t border-[color:var(--border-subtle)] pt-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">SLA credits</h3>
          {canManage && !editingRules && (
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setEditingRules(true)}>
              Edit rules
            </button>
          )}
        </div>
        {editingRules ? (
          <div className="space-y-2">
            {rules.map((r, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2 text-sm">
                <select className={field} aria-label="Priority" value={r.priority} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, priority: e.target.value as ContractSlaCreditRule['priority'] } : x)))}>
                  {PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {p[0].toUpperCase() + p.slice(1)}
                    </option>
                  ))}
                </select>
                <select className={field} aria-label="Breach" value={r.breach} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, breach: e.target.value as ContractSlaCreditRule['breach'] } : x)))}>
                  <option value="first_response">First response breach</option>
                  <option value="resolution">Resolution breach</option>
                </select>
                <input className={`${field} w-20`} type="number" min={0} max={100} aria-label="Percent of the monthly fee" value={r.percent} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, percent: Number(e.target.value) } : x)))} />
                <span>% of the monthly fee</span>
                <button type="button" className="text-xs text-[color:var(--text-muted)] hover:underline" onClick={() => setRules(rules.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
            ))}
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setRules([...rules, { priority: 'urgent', breach: 'resolution', percent: 5 }])}>
              Add a rule
            </button>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-2">
                Cap at
                <input className={`${field} w-20`} type="number" min={0} max={100} aria-label="Cap percent" value={cap} onChange={(e) => setCap(e.target.value)} />% a month
              </label>
              <label className="flex items-center gap-2">
                Monthly fee
                <input className={`${field} w-28`} type="number" min={0} aria-label="Monthly fee" placeholder={String(data.monthlyFee)} value={fee} onChange={(e) => setFee(e.target.value)} />
              </label>
              <label className="flex items-center gap-2">
                Each missed Monitor SLO
                <input className={`${field} w-20`} type="number" min={0} max={100} aria-label="Percent per missed SLO" value={sloCredit} onChange={(e) => setSloCredit(e.target.value)} />% of the monthly fee
              </label>
            </div>
            <div className="flex gap-2">
              <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" onClick={() => void saveRules()}>
                Save rules
              </button>
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setEditingRules(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : data.slaCreditRules.length || data.sloCreditPercent ? (
          <ul className="text-sm" aria-label="Credit rules">
            {data.slaCreditRules.map((r) => (
              <li key={`${r.priority}:${r.breach}`}>
                {r.priority[0].toUpperCase() + r.priority.slice(1)} · {BREACH[r.breach].toLowerCase()} breach: {r.percent}% of {money(data.monthlyFee, data.currency)}
              </li>
            ))}
            {data.sloCreditPercent ? (
              <li>
                Each missed Monitor SLO: {data.sloCreditPercent}% of {money(data.monthlyFee, data.currency)}
              </li>
            ) : null}
            {data.slaCreditCapPercent != null && <li className="text-[color:var(--text-muted)]">Capped at {data.slaCreditCapPercent}% a month</li>}
          </ul>
        ) : (
          <p className="text-sm text-[color:var(--text-muted)]">No credit rules, so breaches give no service credit.</p>
        )}

        <div className="flex items-center gap-2 pt-2 text-sm">
          <label htmlFor="sla-month">SLA report for</label>
          <input id="sla-month" className={field} type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        </div>
        {report && (
          <div className="space-y-2 text-sm" aria-label="SLA report">
            <p>
              {report.tickets} ticket{report.tickets === 1 ? '' : 's'} due this month, {report.breaches.length} breach{report.breaches.length === 1 ? '' : 'es'}.
              {report.amount > 0 && (
                <>
                  {' '}
                  Credit: <strong>{money(report.amount, report.currency)}</strong> ({report.cappedPercent}%{report.percent > report.cappedPercent ? `, capped from ${report.percent}%` : ''}).
                </>
              )}
            </p>
            {report.breaches.length > 0 && (
              <ul className="space-y-0.5 text-xs text-[color:var(--text-muted)]">
                {report.breaches.map((b) => (
                  <li key={`${b.ticketId}:${b.breach}`}>
                    {b.subject} · {b.priority} · {BREACH[b.breach]} due {day(b.dueAt)}
                    {b.metAt ? `, met ${day(b.metAt)}` : ', not met'} · {b.percent}%
                  </li>
                ))}
              </ul>
            )}
            {(report.sloBreaches ?? []).length > 0 && (
              <ul className="space-y-0.5 text-xs text-[color:var(--text-muted)]" aria-label="Missed SLOs">
                {(report.sloBreaches ?? []).map((b) => (
                  <li key={b.sloId}>
                    SLO missed: {b.name} ({b.project}) · {b.objective}, was {b.value}% · {b.percent}%
                  </li>
                ))}
              </ul>
            )}
            {credit ? (
              <div className="space-y-2">
                <p>
                  Credit {credit.status === 'owed' ? 'owed' : credit.status === 'applied' ? (credit.appliedAs === 'credit_note' ? 'given as a credit note' : 'put on the next invoice') : `waived: ${credit.reason ?? ''}`}
                  {credit.status === 'owed' ? `: ${money(credit.amount, credit.currency)}` : ''}
                </p>
                {canManage && credit.status === 'owed' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="btn-secondary rounded-lg px-3 py-1.5 text-sm"
                      onClick={async () => take(await contractsApi.applySlaCredit(contract._id, credit._id, { as: 'next_invoice' }, token))}
                    >
                      Put on the next invoice
                    </button>
                    {sentInvoices.length > 0 && (
                      <>
                        <select className={field} aria-label="Invoice to credit" value={creditInvoice} onChange={(e) => setCreditInvoice(e.target.value)}>
                          <option value="">Credit note on…</option>
                          {sentInvoices.map((i) => (
                            <option key={i._id} value={i._id}>
                              {i.number}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn-secondary rounded-lg px-3 py-1.5 text-sm"
                          disabled={!creditInvoice}
                          onClick={async () => take(await contractsApi.applySlaCredit(contract._id, credit._id, { as: 'credit_note', invoiceId: creditInvoice }, token))}
                        >
                          Issue credit note
                        </button>
                      </>
                    )}
                    {waiving === credit._id ? (
                      <>
                        <input className={field} placeholder="Why waive it?" aria-label="Reason for waiving" value={reason} onChange={(e) => setReason(e.target.value)} />
                        <button
                          type="button"
                          className="btn-secondary rounded-lg px-3 py-1.5 text-sm"
                          disabled={!reason.trim()}
                          onClick={async () => {
                            if (take(await contractsApi.waiveSlaCredit(contract._id, credit._id, reason.trim(), token))) {
                              setWaiving(null);
                              setReason('');
                            }
                          }}
                        >
                          Waive
                        </button>
                      </>
                    ) : (
                      <button type="button" className="text-xs text-[color:var(--text-muted)] hover:underline" onClick={() => setWaiving(credit._id)}>
                        Waive…
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              canManage &&
              report.ended &&
              report.amount > 0 && (
                <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" onClick={async () => take(await contractsApi.recordSlaCredit(contract._id, report.month, token))}>
                  Record the credit
                </button>
              )
            )}
          </div>
        )}
      </div>
    </section>
  );
}
