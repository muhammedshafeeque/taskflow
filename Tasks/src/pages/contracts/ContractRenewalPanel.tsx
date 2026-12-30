import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  contractsApi,
  crmApi,
  type ContractRenewalEntry,
  type ContractSettings,
  type CrmContract,
  type CrmPipeline,
} from '../../lib/api';

/** Renewal terms, key dates and the renewal deal of a contract, and the workspace's renewal settings (AUT-139). */

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
const field = 'mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm';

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

function inDays(n: number | null | undefined): string {
  if (n === null || n === undefined) return '';
  if (n === 0) return 'today';
  if (n < 0) return `${-n} day${n === -1 ? '' : 's'} ago`;
  return `in ${n} day${n === 1 ? '' : 's'}`;
}

/** One line of the renewal history. */
export function renewalHistoryText(h: ContractRenewalEntry, fallbackCurrency = 'USD'): string {
  const text = renewalActionText(h, fallbackCurrency);
  const who = h.approvedBy && typeof h.approvedBy === 'object' ? h.approvedBy.name || h.approvedBy.email : null;
  return `${text}${who ? ` · by ${who}` : ''}${h.undoneAt ? ' (undone)' : ''}`;
}

function renewalActionText(h: ContractRenewalEntry, fallbackCurrency: string): string {
  const cur = h.currency || fallbackCurrency;
  switch (h.action) {
    case 'auto_renewed':
      return `Auto-renewed to ${day(h.newEndDate)}${h.terms && h.terms > 1 ? ` (${h.terms} terms)` : ''}`;
    case 'renewed':
      return `Renewed to ${day(h.newEndDate)} at ${money(h.newValue, cur)}${h.previousValue != null ? ` (was ${money(h.previousValue, cur)})` : ''}`;
    case 'renewal_lost':
      return `Renewal lost${h.reason ? `: ${h.reason}` : ''}. Expires after ${day(h.previousEndDate)}`;
    case 'renewal_undone':
      return h.reason || 'Renewal deal reopened';
    default:
      return `Expired after ${day(h.previousEndDate)}`;
  }
}

function ownerName(deal: CrmContract['renewalDeal']): string | null {
  const o = deal?.ownerId;
  if (!o || typeof o === 'string') return null;
  return o.name || o.email || null;
}

export function ContractRenewalPanel({
  contract,
  token,
  canManage,
  onChange,
}: {
  contract: CrmContract;
  token: string;
  canManage: boolean;
  onChange: (c: CrmContract) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const [term, setTerm] = useState('');
  const [uplift, setUplift] = useState('');
  const [owner, setOwner] = useState('');
  const [people, setPeople] = useState<Array<{ userId: string; name: string; email: string }>>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!editing || people.length) return;
    void contractsApi.signatoryCandidates(contract._id, token).then((r) => {
      if (r.success && r.data) setPeople(r.data.company);
    });
  }, [editing, people.length, contract._id, token]);

  function startEdit() {
    setNotice(contract.noticePeriodDays != null ? String(contract.noticePeriodDays) : '');
    setTerm(contract.renewalTermMonths != null ? String(contract.renewalTermMonths) : '');
    setUplift(contract.upliftPercent != null ? String(contract.upliftPercent) : '');
    setOwner(contract.renewalOwnerId ? String(contract.renewalOwnerId) : '');
    setError('');
    setEditing(true);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    const res = await contractsApi.update(
      contract._id,
      {
        noticePeriodDays: notice === '' ? null : Number(notice),
        renewalTermMonths: term === '' ? null : Number(term),
        upliftPercent: uplift === '' ? null : Number(uplift),
        renewalOwnerId: owner || null,
      },
      token
    );
    setSaving(false);
    if (!res.success) {
      setError((res as { message?: string }).message ?? 'Could not save the renewal terms');
      return;
    }
    const fresh = await contractsApi.get(contract._id, token);
    if (fresh.success && fresh.data) onChange(fresh.data);
    setEditing(false);
  }

  const k = contract.keyDates;
  const deal = contract.renewalDeal;
  const soon = k?.daysToNotice != null && k.daysToNotice >= 0 && k.daysToNotice <= 30;

  return (
    <section className={box} aria-label="Renewal">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Renewal</h2>
          <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">
            The notice deadline is the last day to cancel or renegotiate. A renewal deal is made ahead of it.
          </p>
        </div>
        {canManage && !editing && (
          <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={startEdit}>
            Edit renewal terms
          </button>
        )}
      </div>

      <dl className="grid gap-4 sm:grid-cols-3" aria-label="Key dates">
        <div>
          <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Notice deadline</dt>
          <dd className={`text-sm mt-0.5 ${soon ? 'text-amber-600 dark:text-amber-400 font-medium' : ''}`}>
            {k?.noticeDeadline ? `${day(k.noticeDeadline)} (${inDays(k.daysToNotice)})` : 'No notice period'}
          </dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Renewal date</dt>
          <dd className="text-sm mt-0.5">{k?.renewalDate ? `${day(k.renewalDate)} (${inDays(k.daysToRenewal)})` : '—'}</dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">End date</dt>
          <dd className="text-sm mt-0.5">{day(k?.endDate ?? contract.endDate)}</dd>
        </div>
      </dl>

      {!editing && (
        <p className="text-[13px] text-[color:var(--text-muted)]">
          {contract.noticePeriodDays ? `${contract.noticePeriodDays} days' notice` : 'No notice period'}
          {' · '}
          {contract.renewalTermMonths ? `renews for ${contract.renewalTermMonths} months` : 'renews for the same term'}
          {' · '}
          {contract.upliftPercent ? `${contract.upliftPercent > 0 ? '+' : ''}${contract.upliftPercent}% on renewal` : 'no price change on renewal'}
        </p>
      )}

      {contract.pendingRenewal && (
        <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-700 dark:text-amber-300">
          The renewal deal was won at {money(contract.pendingRenewal.value, contract.pendingRenewal.currency)}. It waits for the approval chain, and the contract is renewed once it is approved.
        </p>
      )}

      {contract.offboarding && (
        <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-700 dark:text-amber-300">
          The renewal was lost: support ends on {day(contract.offboarding.supportEndsOn)}. The offboarding checklist is under Obligations
          {contract.offboarding.ticketsFlagged ? `, and ${contract.offboarding.ticketsFlagged} open ticket${contract.offboarding.ticketsFlagged === 1 ? ' is' : 's are'} flagged` : ''}.
        </p>
      )}

      {deal && (
        <div className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm flex flex-wrap justify-between gap-2">
          <span>
            <Link to={`/crm/deals/${deal._id}`} className="text-[color:var(--accent)] hover:underline">
              {deal.title}
            </Link>
            <span className="text-[color:var(--text-muted)] capitalize"> · {deal.status}</span>
            {ownerName(deal) && <span className="text-[color:var(--text-muted)]"> · {ownerName(deal)}</span>}
          </span>
          <span className="tabular-nums">{money(deal.value, deal.currency)}</span>
        </div>
      )}

      {editing && (
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Notice period (days)
            <input className={field} type="number" min={0} max={3650} value={notice} onChange={(e) => setNotice(e.target.value)} />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Renewal term (months)
            <input className={field} type="number" min={1} max={120} placeholder="Same as now" value={term} onChange={(e) => setTerm(e.target.value)} />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Price change on renewal (%)
            <input className={field} type="number" step="0.1" min={-100} max={1000} value={uplift} onChange={(e) => setUplift(e.target.value)} />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Renewal owner
            <select className={field} value={owner} onChange={(e) => setOwner(e.target.value)}>
              <option value="">The deal owner</option>
              {owner && !people.some((p) => p.userId === owner) && <option value={owner}>Current owner</option>}
              {people.map((p) => (
                <option key={p.userId} value={p.userId}>
                  {p.name || p.email}
                </option>
              ))}
            </select>
          </label>
          {error && <p className="sm:col-span-2 text-sm text-red-500">{error}</p>}
          <div className="sm:col-span-2 flex gap-2 justify-end">
            <button type="button" className="px-3 py-1.5 rounded-lg text-sm" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary px-3 py-1.5 rounded-lg text-sm" disabled={saving}>
              {saving ? 'Saving…' : 'Save renewal terms'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/** Workspace renewal settings: reminder lead times and renewal deals. */
export function RenewalSettingsCard({ token, canManage }: { token: string; canManage: boolean }) {
  const [settings, setSettings] = useState<ContractSettings | null>(null);
  const [pipelines, setPipelines] = useState<CrmPipeline[]>([]);
  const [days, setDays] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    void contractsApi.settings(token).then((r) => {
      if (r.success && r.data) {
        setSettings(r.data);
        setDays((r.data.renewalReminderDays ?? []).join(', '));
      }
    });
    if (canManage) {
      void crmApi.listPipelines(token).then((r) => {
        if (r.success && r.data) setPipelines(r.data);
      });
    }
  }, [token, canManage]);

  async function save(patch: Parameters<typeof contractsApi.updateSettings>[0]) {
    setMessage('');
    const r = await contractsApi.updateSettings(patch, token);
    if (r.success && r.data) {
      setSettings(r.data);
      setDays(r.data.renewalReminderDays.join(', '));
      setMessage('Saved');
    } else {
      setMessage((r as { message?: string }).message ?? 'Could not save');
    }
  }

  if (!settings) return null;
  return (
    <section className={box} aria-label="Renewal settings">
      <div>
        <h2 className="text-sm font-semibold">Renewal settings</h2>
        <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">
          Reminders count back from each contract's notice deadline, or its renewal date when it has no notice period.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-xs text-[color:var(--text-muted)]">
          Reminders (days before)
          <input
            className={field}
            value={days}
            disabled={!canManage}
            onChange={(e) => setDays(e.target.value)}
            onBlur={() => {
              const list = days.split(',').map((v) => v.trim()).filter(Boolean).map(Number);
              if (list.join(',') !== settings.renewalReminderDays.join(',')) void save({ renewalReminderDays: list });
            }}
          />
        </label>
        <label className="block text-xs text-[color:var(--text-muted)]">
          Make the renewal deal (days before)
          <input
            className={field}
            type="number"
            min={0}
            max={365}
            disabled={!canManage}
            defaultValue={settings.renewalDealLeadDays}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (n !== settings.renewalDealLeadDays) void save({ renewalDealLeadDays: n });
            }}
          />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={settings.renewalDealsEnabled}
            disabled={!canManage}
            onChange={(e) => void save({ renewalDealsEnabled: e.target.checked })}
          />
          Make renewal deals
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={settings.renewalsNeedApproval !== false}
            disabled={!canManage}
            onChange={(e) => void save({ renewalsNeedApproval: e.target.checked })}
          />
          Renewals that raise the value go through the contract approval chain
        </label>
        {canManage && (
          <label className="block text-xs text-[color:var(--text-muted)]">
            Renewal pipeline
            <select
              className={field}
              value={settings.renewalPipelineId ?? ''}
              onChange={(e) => void save({ renewalPipelineId: e.target.value || null })}
            >
              <option value="">Default pipeline</option>
              {pipelines.map((p) => (
                <option key={p._id} value={p._id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {message && <p className="text-xs text-[color:var(--text-muted)]">{message}</p>}
    </section>
  );
}
