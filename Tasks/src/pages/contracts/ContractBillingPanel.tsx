import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  contractsApi,
  milestonesApi,
  projectsApi,
  type ContractBilling,
  type ContractBillingRowInput,
  type CrmContract,
  type Milestone,
} from '../../lib/api';

/** The contract's payment schedule: instalments, milestone payments and overage, with billed and remaining (AUT-140). */

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
const field = 'w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-2 py-1.5 text-sm';

function money(n: number | undefined | null, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(n) || 0);
  } catch {
    return `${currency} ${(Number(n) || 0).toLocaleString()}`;
  }
}

function day(v?: string | null): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
}

const moneyList = (list: Array<{ currency: string; value: number }>, fallback: string) =>
  list.length ? list.map((m) => money(m.value, m.currency)).join(' · ') : money(0, fallback);

type Draft = { label: string; by: 'amount' | 'percent'; value: string; when: 'date' | 'milestone'; dueDate: string; milestoneId: string };

const emptyDraft = (): Draft => ({ label: '', by: 'amount', value: '', when: 'date', dueDate: '', milestoneId: '' });

function projectIdOf(c: CrmContract): string {
  const p = c.projectId as unknown;
  if (!p) return '';
  return typeof p === 'object' ? String((p as { _id?: string })._id ?? '') : String(p);
}

export function ContractBillingPanel({
  contract,
  token,
  canManage,
}: {
  contract: CrmContract;
  token: string;
  canManage: boolean;
}) {
  const [billing, setBilling] = useState<ContractBilling | null>(contract.billing ?? null);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [overage, setOverage] = useState(contract.billing?.overageRate != null ? String(contract.billing.overageRate) : '');
  const [error, setError] = useState('');
  const projectId = projectIdOf(contract);
  const [projects, setProjects] = useState<Array<{ _id: string; name: string; key?: string }>>([]);
  const isRetainerKind = contract.kind === 'retainer' || contract.kind === 'amc';

  useEffect(() => {
    if (!canManage || !isRetainerKind) return;
    void projectsApi.list(1, 100, token).then((r) => {
      if (r.success && r.data) setProjects((r.data.data ?? []).map((p) => ({ _id: p._id, name: p.name, key: p.key })));
    });
  }, [canManage, isRetainerKind, token]);

  // A new contract billing from the parent replaces the one shown (adjusted while rendering, not in an effect).
  const [billingFrom, setBillingFrom] = useState(contract.billing);
  if (billingFrom !== contract.billing) {
    setBillingFrom(contract.billing);
    setBilling(contract.billing ?? null);
  }

  useEffect(() => {
    if (!editing || !projectId) return;
    void milestonesApi.list(projectId, token).then((r) => {
      if (r.success && r.data) setMilestones(r.data);
    });
  }, [editing, projectId, token]);

  async function run(p: Promise<{ success: boolean; data?: ContractBilling; message?: string }>) {
    setError('');
    const r = await p;
    if (r.success && r.data) {
      setBilling(r.data);
      return true;
    }
    setError(r.message ?? 'Could not change the billing schedule');
    return false;
  }

  function startEdit() {
    const scheduled = (billing?.rows ?? []).filter((r) => r.status === 'scheduled');
    setDrafts(
      scheduled.length
        ? scheduled.map((r) => ({
            label: r.label,
            by: r.amount != null ? 'amount' : 'percent',
            value: String(r.amount ?? r.percent ?? ''),
            when: r.milestoneId ? 'milestone' : 'date',
            dueDate: r.dueDate ? r.dueDate.slice(0, 10) : '',
            milestoneId: r.milestoneId ?? '',
          }))
        : [emptyDraft()]
    );
    setEditing(true);
  }

  async function saveManual() {
    const rows: ContractBillingRowInput[] = drafts
      .filter((d) => d.label.trim() || d.value)
      .map((d) => ({
        label: d.label.trim(),
        ...(d.by === 'amount' ? { amount: Number(d.value) } : { percent: Number(d.value) }),
        ...(d.when === 'date' ? { dueDate: d.dueDate || undefined } : { milestoneId: d.milestoneId || undefined }),
      }));
    if (await run(contractsApi.setBillingSchedule(contract._id, rows, token))) setEditing(false);
  }

  const set = (i: number, patch: Partial<Draft>) => setDrafts((list) => list.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const rows = billing?.rows ?? [];
  const cur = billing?.currency ?? contract.currency ?? 'USD';
  const isRetainer = contract.kind === 'retainer' || contract.kind === 'amc';

  return (
    <section className={box} aria-label="Billing schedule">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Billing schedule</h2>
          <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">
            Draft invoices are made on each due date and go through invoice approval when sent.
          </p>
        </div>
        {canManage && !editing && (
          <div className="flex gap-3 text-xs">
            <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => void run(contractsApi.generateBillingSchedule(contract._id, token))}>
              Make from billing cycle
            </button>
            <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={startEdit}>
              Set payments by hand
            </button>
          </div>
        )}
      </div>

      {billing && (
        <dl className="grid gap-3 sm:grid-cols-4 text-sm" aria-label="Billed and remaining">
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Billed</dt>
            <dd className="tabular-nums">{moneyList(billing.billedByCurrency, cur)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Paid</dt>
            <dd className="tabular-nums">{moneyList(billing.paidByCurrency, cur)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Upcoming</dt>
            <dd className="tabular-nums">{money(billing.upcoming, cur)}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Left of this term</dt>
            <dd className="tabular-nums">{money(billing.remaining, cur)}</dd>
          </div>
        </dl>
      )}

      {!editing && (rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No billing schedule yet.</p>
      ) : (
        <table className="w-full text-sm" aria-label="Payment schedule">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <th className="py-1 font-medium">Payment</th>
              <th className="py-1 font-medium">When</th>
              <th className="py-1 font-medium text-right">Amount</th>
              <th className="py-1 font-medium text-right">Invoice</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5">{r.label}</td>
                <td className="py-1.5 text-[color:var(--text-muted)]">
                  {r.milestone ? `When "${r.milestone.name}" is done${r.milestone.done ? ' (done)' : ''}` : r.kind === 'overage' ? `${r.hours}h at ${money(r.rate, cur)}` : day(r.dueDate)}
                </td>
                <td className="py-1.5 text-right tabular-nums">
                  {money(r.billedAmount, cur)}
                  {r.percent != null && r.amount == null ? <span className="text-[color:var(--text-muted)]"> ({r.percent}%)</span> : null}
                </td>
                <td className="py-1.5 text-right">
                  {r.invoice ? (
                    <Link to={`/billing/invoices/${r.invoice._id}`} className="text-[color:var(--accent)] hover:underline">
                      {r.invoice.number}
                    </Link>
                  ) : (
                    <span className="text-[color:var(--text-muted)] capitalize">{r.status}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}

      {editing && (
        <div className="space-y-2">
          {drafts.map((d, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[2fr_1fr_1fr_1fr_2fr_auto] items-center">
              <input aria-label={`Payment ${i + 1} name`} className={field} placeholder="Name" value={d.label} onChange={(e) => set(i, { label: e.target.value })} />
              <select aria-label={`Payment ${i + 1} by`} className={field} value={d.by} onChange={(e) => set(i, { by: e.target.value as Draft['by'] })}>
                <option value="amount">Amount</option>
                <option value="percent">% of value</option>
              </select>
              <input aria-label={`Payment ${i + 1} value`} className={field} type="number" min={0} step="0.01" value={d.value} onChange={(e) => set(i, { value: e.target.value })} />
              <select aria-label={`Payment ${i + 1} due`} className={field} value={d.when} onChange={(e) => set(i, { when: e.target.value as Draft['when'] })}>
                <option value="date">On a date</option>
                {projectId && <option value="milestone">When a milestone is done</option>}
              </select>
              {d.when === 'date' ? (
                <input aria-label={`Payment ${i + 1} date`} className={field} type="date" value={d.dueDate} onChange={(e) => set(i, { dueDate: e.target.value })} />
              ) : (
                <select aria-label={`Payment ${i + 1} milestone`} className={field} value={d.milestoneId} onChange={(e) => set(i, { milestoneId: e.target.value })}>
                  <option value="">Choose a milestone</option>
                  {milestones.map((m) => (
                    <option key={m._id} value={m._id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              )}
              <button type="button" className="text-xs text-red-500" aria-label={`Remove payment ${i + 1}`} onClick={() => setDrafts((list) => list.filter((_, j) => j !== i))}>
                Remove
              </button>
            </div>
          ))}
          <div className="flex flex-wrap justify-between gap-2">
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setDrafts((list) => [...list, emptyDraft()])}>
              Add payment
            </button>
            <div className="flex gap-2">
              <button type="button" className="px-3 py-1.5 rounded-lg text-sm" onClick={() => setEditing(false)}>
                Cancel
              </button>
              <button type="button" className="btn-primary px-3 py-1.5 rounded-lg text-sm" onClick={() => void saveManual()}>
                Save schedule
              </button>
            </div>
          </div>
        </div>
      )}

      {isRetainer && canManage && (
        <label className="flex flex-wrap items-center gap-2 text-xs text-[color:var(--text-muted)]">
          Overage rate per hour over the included hours
          <input
            className={`${field} w-28`}
            type="number"
            min={0}
            step="0.01"
            value={overage}
            onChange={(e) => setOverage(e.target.value)}
            onBlur={() => {
              const next = overage === '' ? null : Number(overage);
              if (next !== (billing?.overageRate ?? null)) void run(contractsApi.setOverageRate(contract._id, next, token));
            }}
          />
          <span>{overage === '' ? 'No overage is billed' : 'Billed when each period ends'}</span>
        </label>
      )}

      {isRetainer && canManage && (
        <fieldset className="space-y-2 text-xs text-[color:var(--text-muted)]" aria-label="Where hours come from">
          <legend className="mb-1">Hours that count toward the included hours</legend>
          <p>{projectId ? 'Time on the linked project counts.' : 'No project is linked.'} Add more projects, or count time on the issues linked from this contract’s tickets.</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {projects
              .filter((p) => p._id !== projectId)
              .map((p) => {
                const ids = billing?.hoursSources?.projectIds ?? [];
                const on = ids.includes(p._id);
                return (
                  <label key={p._id} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() =>
                        void run(contractsApi.setHoursSources(contract._id, { projectIds: on ? ids.filter((x) => x !== p._id) : [...ids, p._id] }, token))
                      }
                    />
                    {p.key ? `${p.key} · ` : ''}
                    {p.name}
                  </label>
                );
              })}
          </div>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={Boolean(billing?.hoursSources?.fromTickets)}
              onChange={(e) => void run(contractsApi.setHoursSources(contract._id, { fromTickets: e.target.checked }, token))}
            />
            Count time on the issues linked from this contract’s support tickets
          </label>
        </fieldset>
      )}

      {error && <p className="text-sm text-red-500">{error}</p>}
    </section>
  );
}
