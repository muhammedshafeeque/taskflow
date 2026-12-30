/**
 * Contracted value per customer over time (AUT-297).
 *
 * For each month, the value of every contract in force at the end of that month, per customer and per
 * currency (currencies are never added together). A contract is in force from when it left draft (or was
 * created already live) until it was cancelled or expired. Its value at a date is its first value, with the
 * value changes in its value history (edits, approved amendments, renewals) applied up to that date.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { CrmContract } from '../models/crmContract.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { contractFilter, type ContractAccess } from '../../contracts/contractAccess';

export type ValueContract = {
  _id: unknown;
  value?: number | null;
  currency?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
  endDate?: Date | string | null;
  cancelledAt?: Date | string | null;
  customerKey: string;
  original?: { value?: number | null } | null;
  valueHistory?: Array<{ at: Date | string; changes: Array<{ field: string; from: unknown; to: unknown }> }> | null;
  statusHistory?: Array<{ at: Date | string; from: string; to: string }> | null;
};

export type ValueRow = { customerKey: string; currency: string; values: number[] };

const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** "2027-03" → the last instant of that month, UTC. */
export function monthEnd(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return Date.UTC(y, m, 1) - 1;
}

/** The months from `from` to `to`, both "YYYY-MM", at most 60. */
export function monthRange(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while ((y < ty || (y === ty && m <= tm)) && out.length < 60) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** When the contract came into force and stopped being in force (NaN = not yet / never). */
function inForce(c: ValueContract): { from: number; to: number } {
  const history = [...(c.statusHistory ?? [])].sort((a, b) => ms(a.at) - ms(b.at));
  const live = history.find((h) => h.from === 'draft' && h.to !== 'draft');
  let from = live ? ms(live.at) : c.status === 'draft' ? NaN : ms(c.createdAt);
  if (!live && history.length && history[0].from !== 'draft') from = ms(c.createdAt);
  const ended = history.find((h) => (h.to === 'cancelled' || h.to === 'expired') && ms(h.at) >= (Number.isNaN(from) ? -Infinity : from));
  let to = ended ? ms(ended.at) : NaN;
  if (Number.isNaN(to) && c.status === 'cancelled') to = ms(c.cancelledAt ?? c.endDate);
  if (Number.isNaN(to) && c.status === 'expired') to = ms(c.endDate);
  return { from, to };
}

/** The contract's value at time t. */
export function valueAt(c: ValueContract, t: number): number {
  const changes = (c.valueHistory ?? [])
    .flatMap((h) => h.changes.filter((x) => x.field === 'value').map((x) => ({ at: ms(h.at), from: Number(x.from) || 0, to: Number(x.to) || 0 })))
    .sort((a, b) => a.at - b.at);
  let v = c.original?.value != null ? Number(c.original.value) : changes.length ? changes[0].from : Number(c.value) || 0;
  for (const ch of changes) if (ch.at <= t) v = ch.to;
  return v;
}

/** Rows per customer and currency, a value per month; contracts not in force count 0 that month. */
export function contractedValueSeries(contracts: ValueContract[], months: string[]): ValueRow[] {
  const ends = months.map(monthEnd);
  const rows = new Map<string, ValueRow>();
  for (const c of contracts) {
    const { from, to } = inForce(c);
    if (Number.isNaN(from)) continue;
    const currency = String(c.currency ?? '').toUpperCase() || 'N/A';
    const key = `${c.customerKey}\u0000${currency}`;
    const row = rows.get(key) ?? { customerKey: c.customerKey, currency, values: months.map(() => 0) };
    ends.forEach((t, i) => {
      if (t < from || (!Number.isNaN(to) && t >= to)) return;
      row.values[i] = round2(row.values[i] + valueAt(c, t));
    });
    rows.set(key, row);
  }
  return [...rows.values()].filter((r) => r.values.some((v) => v !== 0));
}

// ── Report ────────────────────────────────────────────────────────────────


const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function thisMonth(offset = 0): string {
  const d = new Date();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Contracted value per customer by month, per currency, for the contracts this viewer may see. Defaults to
 * the last 12 months.
 */
export async function contractedValueReport(workspaceId: string | null | undefined, access: ContractAccess, query: { from?: string; to?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const from = query.from || thisMonth(-11);
  const to = query.to || thisMonth(0);
  if (!MONTH.test(from) || !MONTH.test(to)) throw new ApiError(400, 'Give months as YYYY-MM');
  if (from > to) throw new ApiError(400, 'The first month must come before the last');
  const months = monthRange(from, to);
  if (months.length >= 60 && months[months.length - 1] !== to) throw new ApiError(400, 'Choose at most 60 months');

  const limits = await contractFilter(workspaceId, access, { forDashboard: true });
  const contracts = await CrmContract.find({ taskflowOrganizationId: orgOid, status: { $ne: 'draft' }, ...(limits.length ? { $and: limits } : {}) })
    .select('value currency status createdAt endDate cancelledAt accountId customerOrgId original valueHistory statusHistory')
    .lean();

  const accountIds = [...new Set(contracts.map((c) => (c.accountId ? String(c.accountId) : '')).filter(Boolean))];
  const orgIds = [...new Set(contracts.map((c) => (c.customerOrgId ? String(c.customerOrgId) : '')).filter(Boolean))];
  const [accounts, orgs] = await Promise.all([
    CrmAccount.find({ _id: { $in: accountIds.map((id) => new mongoose.Types.ObjectId(id)) }, taskflowOrganizationId: orgOid }).select('name').lean(),
    CustomerOrg.find({ _id: { $in: orgIds.map((id) => new mongoose.Types.ObjectId(id)) }, taskflowOrganizationId: orgOid }).select('name').lean(),
  ]);
  const names = new Map<string, { type: 'account' | 'customer' | 'none'; id: string | null; name: string }>();
  for (const a of accounts) names.set(`account:${a._id}`, { type: 'account', id: String(a._id), name: a.name });
  for (const o of orgs) names.set(`customer:${o._id}`, { type: 'customer', id: String(o._id), name: (o as { name?: string }).name ?? 'Customer' });
  names.set('none', { type: 'none', id: null, name: 'No customer' });

  const keyOf = (c: (typeof contracts)[number]) =>
    c.accountId && names.has(`account:${c.accountId}`) ? `account:${c.accountId}` : c.customerOrgId && names.has(`customer:${c.customerOrgId}`) ? `customer:${c.customerOrgId}` : 'none';
  const rows = contractedValueSeries(
    contracts.map((c) => ({ ...(c as unknown as Omit<ValueContract, 'customerKey'>), customerKey: keyOf(c) })),
    months
  );

  const totals = new Map<string, number[]>();
  for (const r of rows) {
    const t = totals.get(r.currency) ?? months.map(() => 0);
    r.values.forEach((v, i) => (t[i] = round2(t[i] + v)));
    totals.set(r.currency, t);
  }
  return {
    months,
    rows: rows
      .map((r) => ({ customer: names.get(r.customerKey)!, currency: r.currency, values: r.values }))
      .sort((a, b) => a.customer.name.localeCompare(b.customer.name) || a.currency.localeCompare(b.currency)),
    totals: [...totals.entries()].map(([currency, values]) => ({ currency, values })).sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}
