import { roundMoney } from '../../../shared/money';
import mongoose from 'mongoose';
import { CrmContract, type ICrmContract, type ICrmContractBillingRow } from '../models/crmContract.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { Milestone } from '../../milestones/milestone.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { claimReminder } from '../../reminders/reminderLog.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { logAudit } from '../../auditLogs/logAudit';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { addMonthsUtc, startOfUtcDay } from './contractLifecycle.service';
import { currentPeriod, hoursUsedFor } from './contractHours';
import { renewalAudience } from './contractRenewals.service';

/**
 * Billing schedule from the contract (AUT-140). A schedule is made from the billing cycle (equal instalments
 * between start and end) or entered as milestone payments (an amount or a percent of the value, due on a date
 * or when a project milestone is done). A job makes a draft invoice for each row when it is due; drafts go
 * through the invoice approval chain when sent. At the end of each billing period, retainer hours above the
 * included hours are invoiced at the overage rate. Invoiced rows never change; new terms change future rows only.
 */

const DAY = 24 * 60 * 60 * 1000;
const BATCH = 200;
const CYCLE_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, annual: 12 };
/** A milestone counts as done when its status says so (the same test the milestone alerts use). */
const DONE = /complete|done|closed/i;

type Id = mongoose.Types.ObjectId | string | null | undefined;
type Row = ICrmContractBillingRow;
type Contract = ICrmContract & { _id: mongoose.Types.ObjectId };

const round2 = (n: number) => Math.round(n * 100) / 100;
const oid = (v: Id) => new mongoose.Types.ObjectId(String(v));
const fmt = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const isLocked = (r: Pick<Row, 'status'>) => r.status === 'invoiced' || r.status === 'invoicing';

/** What a row bills: its amount, or its percent of the contract value. */
export function rowAmount(r: Pick<Row, 'amount' | 'percent'>, contractValue: number): number {
  if (r.amount != null) return round2(Number(r.amount) || 0);
  if (r.percent != null) return round2(((Number(contractValue) || 0) * Number(r.percent)) / 100);
  return 0;
}

export type CyclePeriod = { start: Date; end: Date };

/** Billing periods from start to end (both inclusive days) following the cycle; a one-time contract is one period. */
export function cyclePeriods(start: Date, end: Date, cycle: string): CyclePeriod[] {
  const from = startOfUtcDay(start);
  const last = startOfUtcDay(end);
  if (last.getTime() < from.getTime()) return [];
  const months = CYCLE_MONTHS[cycle];
  if (!months) return [{ start: from, end: last }];
  const out: CyclePeriod[] = [];
  for (let k = 0; k < 600; k++) {
    const s = addMonthsUtc(from, k * months);
    if (s.getTime() > last.getTime()) break;
    const next = addMonthsUtc(from, (k + 1) * months);
    out.push({ start: s, end: new Date(Math.min(next.getTime() - DAY, last.getTime())) });
  }
  return out;
}

/** The start of the current term: the day after the last renewal's old end date, else the start date. */
export function termStartOf(c: Pick<ICrmContract, 'startDate' | 'renewalHistory'>): Date {
  let start = startOfUtcDay(new Date(c.startDate));
  for (const h of c.renewalHistory ?? []) {
    if ((h.action === 'renewed' || h.action === 'auto_renewed') && !h.undoneAt && h.previousEndDate && h.newEndDate && new Date(h.newEndDate) > new Date(h.previousEndDate)) {
      const next = new Date(startOfUtcDay(new Date(h.previousEndDate)).getTime() + DAY);
      if (next > start) start = next;
    }
  }
  return start;
}

/**
 * Instalment rows for the contract's value over the current term, split equally over the billing periods that
 * are not invoiced yet. Invoiced instalments keep their amounts; what is left of the value is spread over the
 * rest. After a renewal the value is the new term's, so the schedule covers the new term.
 */
export function buildInstalments(
  c: Pick<ICrmContract, 'value' | 'startDate' | 'endDate' | 'billingCycle' | 'renewalHistory'>,
  existing: Row[] = []
): Array<Omit<Row, '_id'>> {
  if (!c.startDate || !c.endDate) throw new ApiError(400, 'A schedule from the billing cycle needs a start and an end date');
  const termStart = termStartOf(c);
  const periods = cyclePeriods(termStart, new Date(c.endDate), c.billingCycle);
  const lockedInstalments = existing.filter(
    (r) => r.kind === 'instalment' && isLocked(r) && r.periodStart && startOfUtcDay(new Date(r.periodStart)).getTime() >= termStart.getTime()
  );
  const billed = lockedInstalments.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const taken = new Set(lockedInstalments.map((r) => (r.periodStart ? startOfUtcDay(new Date(r.periodStart)).getTime() : -1)));
  const open = periods.filter((p) => !taken.has(p.start.getTime()));
  const remaining = round2((Number(c.value) || 0) - billed);
  if (!open.length) return [];
  if (remaining <= 0) throw new ApiError(400, 'The invoiced instalments already cover the contract value');
  const each = Math.floor((remaining / open.length) * 100) / 100;
  return open.map((p, i) => ({
    kind: 'instalment' as const,
    label: open.length === 1 && periods.length === 1 ? 'Contract fee' : `Instalment ${periods.findIndex((x) => x.start.getTime() === p.start.getTime()) + 1} of ${periods.length}`,
    // The last instalment takes the rounding, so the rows add up to the value exactly.
    amount: i === open.length - 1 ? round2(remaining - each * (open.length - 1)) : each,
    dueDate: p.start,
    periodStart: p.start,
    periodEnd: p.end,
    status: 'scheduled' as const,
  }));
}

/** Scheduled instalments of earlier terms: still owed, so a new schedule keeps them. */
function earlierTermRows(c: Pick<ICrmContract, 'startDate' | 'renewalHistory'>, existing: Row[]): Row[] {
  const termStart = termStartOf(c).getTime();
  return existing.filter((r) => r.kind === 'instalment' && r.status === 'scheduled' && r.periodStart && startOfUtcDay(new Date(r.periodStart)).getTime() < termStart);
}

async function loadContract(id: string, workspaceId: string | null | undefined): Promise<Contract> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Contract not found');
  const c = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c) throw new ApiError(404, 'Contract not found');
  return c as unknown as Contract;
}

function audit(userId: string | undefined, action: string, id: unknown, meta: Record<string, unknown>) {
  logAudit({ userId, action, resourceType: 'crm_contract', resourceId: String(id), meta });
}

/** Replaces the scheduled rows, keeping invoiced ones, only if nobody changed the schedule meanwhile. */
async function saveRows(c: Contract, rows: Array<Omit<Row, '_id'> | Row>, mode: 'cycle' | 'manual') {
  const before = (c.billingSchedule ?? []).map((r) => `${r._id}:${r.status}`).join(',');
  const kept = (c.billingSchedule ?? []).filter((r) => r.status !== 'scheduled');
  const current = await CrmContract.findById(c._id).select('billingSchedule').lean();
  if ((current?.billingSchedule ?? []).map((r) => `${r._id}:${r.status}`).join(',') !== before) {
    throw new ApiError(409, 'The billing schedule changed meanwhile. Reload and try again');
  }
  await CrmContract.updateOne({ _id: c._id }, { $set: { billingSchedule: [...kept, ...rows], billingScheduleMode: mode } });
}

/** Makes the schedule from the billing cycle: equal instalments over the periods not invoiced yet. */
export async function generateCycleSchedule(id: string, workspaceId: string | null | undefined, userId?: string) {
  const c = await loadContract(id, workspaceId);
  if (c.status === 'cancelled' || c.status === 'expired') throw new ApiError(400, `This contract is ${c.status}`);
  const existing = c.billingSchedule ?? [];
  if (existing.some((r) => r.kind === 'milestone' && r.status === 'scheduled')) {
    throw new ApiError(400, 'This contract is billed by milestones. Remove the scheduled milestone payments first');
  }
  const rows = [...earlierTermRows(c, existing), ...buildInstalments(c, existing)];
  await saveRows(c, rows, 'cycle');
  audit(userId, 'contract.billing_schedule_set', c._id, { mode: 'cycle', rows: rows.length });
  return billingViewFor(id, workspaceId);
}

/**
 * Sets the schedule by hand: milestone payments and dated instalments. Invoiced rows stay; the scheduled rows
 * are replaced by the ones given. Together they may not bill more than the contract value.
 */
export async function setManualSchedule(id: string, workspaceId: string | null | undefined, input: unknown, userId?: string) {
  const c = await loadContract(id, workspaceId);
  if (c.status === 'cancelled' || c.status === 'expired') throw new ApiError(400, `This contract is ${c.status}`);
  if (!Array.isArray(input)) throw new ApiError(400, 'Send the schedule as a list of rows');
  if (input.length > 120) throw new ApiError(400, 'A schedule has at most 120 rows');
  const milestoneIds: string[] = [];
  const rows: Array<Omit<Row, '_id'>> = input.map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const label = String(r.label ?? '').trim();
    if (!label) throw new ApiError(400, `Row ${i + 1} needs a name`);
    const kind = r.kind === 'instalment' ? 'instalment' : 'milestone';
    const hasAmount = r.amount !== undefined && r.amount !== null && r.amount !== '';
    const hasPercent = r.percent !== undefined && r.percent !== null && r.percent !== '';
    if (hasAmount === hasPercent) throw new ApiError(400, `Row ${i + 1}: give an amount or a percent of the value`);
    const amount = hasAmount ? Number(r.amount) : undefined;
    const percent = hasPercent ? Number(r.percent) : undefined;
    if (amount !== undefined && !(amount > 0)) throw new ApiError(400, `Row ${i + 1}: the amount must be more than 0`);
    if (percent !== undefined && !(percent > 0 && percent <= 100)) throw new ApiError(400, `Row ${i + 1}: the percent must be above 0 and at most 100`);
    const dueDate = r.dueDate ? new Date(String(r.dueDate)) : undefined;
    if (dueDate && Number.isNaN(dueDate.getTime())) throw new ApiError(400, `Row ${i + 1}: the due date is not valid`);
    const milestoneId = r.milestoneId ? String(r.milestoneId) : undefined;
    if (milestoneId && !mongoose.isValidObjectId(milestoneId)) throw new ApiError(400, `Row ${i + 1}: the milestone is not valid`);
    if (!dueDate && !milestoneId) throw new ApiError(400, `Row ${i + 1}: give a due date or a project milestone`);
    if (milestoneId) milestoneIds.push(milestoneId);
    return {
      kind,
      label: label.slice(0, 300),
      amount: amount !== undefined ? round2(amount) : undefined,
      percent,
      dueDate: dueDate ? startOfUtcDay(dueDate) : undefined,
      milestoneId: milestoneId ? oid(milestoneId) : undefined,
      status: 'scheduled' as const,
    };
  });
  if (milestoneIds.length) {
    if (!c.projectId) throw new ApiError(400, 'Link the contract to a project to bill on its milestones');
    const found = await Milestone.countDocuments({ _id: { $in: [...new Set(milestoneIds)] }, project: c.projectId });
    if (found !== new Set(milestoneIds).size) throw new ApiError(400, "A milestone is not in the contract's project");
  }
  // What this term already billed counts against the value; earlier terms had their own value.
  const termStart = termStartOf(c).getTime();
  const when = (r: Row) => new Date((r.periodStart ?? r.dueDate ?? r.invoicedAt ?? c.startDate) as Date).getTime();
  const kept = (c.billingSchedule ?? []).filter((r) => isLocked(r) && r.kind !== 'overage' && when(r) >= termStart);
  const total = [...kept, ...rows].reduce((s, r) => s + rowAmount(r, c.value), 0);
  if (total > (Number(c.value) || 0) + 0.005) {
    throw new ApiError(400, `The schedule bills ${round2(total)} but the contract value is ${c.value}`);
  }
  await saveRows(c, rows, 'manual');
  audit(userId, 'contract.billing_schedule_set', c._id, { mode: 'manual', rows: rows.length });
  return billingViewFor(id, workspaceId);
}

/** After the value or dates change: a cycle schedule is remade for the rows not invoiced yet (amendments, renewals). */
export async function refreshCycleSchedule(contractId: Id): Promise<void> {
  const c = (await CrmContract.findById(contractId).lean()) as unknown as Contract | null;
  if (!c || c.billingScheduleMode !== 'cycle' || c.status === 'cancelled') return;
  try {
    const existing = c.billingSchedule ?? [];
    await saveRows(c, [...earlierTermRows(c, existing), ...buildInstalments(c, existing)], 'cycle');
  } catch (err) {
    // Nothing left to bill, or the dates no longer allow a cycle schedule: the invoiced rows stay as they are.
    if (!(err instanceof ApiError)) throw err;
  }
}

// ── The view on the contract page ───────────────────────────────────────

type Money = { currency: string; value: number };

function addTo(map: Map<string, number>, currency: string, value: number) {
  map.set(currency, round2((map.get(currency) ?? 0) + value));
}
const listOf = (map: Map<string, number>): Money[] => [...map.entries()].map(([currency, value]) => ({ currency, value }));

/** The schedule with what each row bills, its invoice, and billed, paid and remaining per currency. */
export async function billingViewOf(
  c: Pick<Contract, '_id' | 'taskflowOrganizationId' | 'value' | 'currency' | 'billingSchedule' | 'billingScheduleMode' | 'overageRate' | 'projectId' | 'startDate' | 'renewalHistory'> &
    Partial<Pick<Contract, 'hoursProjectIds' | 'hoursFromTickets'>>
) {
  const invoices = await BillingInvoice.find({ taskflowOrganizationId: c.taskflowOrganizationId, contractId: c._id, status: { $ne: 'void' } })
    .select('number status subtotal total amountPaid currency issueDate')
    .sort({ issueDate: 1 })
    .lean();
  const byId = new Map(invoices.map((i) => [String(i._id), i]));
  const milestoneIds = (c.billingSchedule ?? []).map((r) => r.milestoneId).filter(Boolean) as mongoose.Types.ObjectId[];
  const milestones = milestoneIds.length
    ? await Milestone.find({ _id: { $in: milestoneIds }, ...(c.projectId ? { project: c.projectId } : {}) }).select('name status dueDate').lean()
    : [];
  const msById = new Map(milestones.map((m) => [String(m._id), m]));

  const billed = new Map<string, number>();
  const paid = new Map<string, number>();
  const termStart = c.startDate ? termStartOf(c).getTime() : 0;
  let billedThisTerm = 0;
  const contractCur = (c.currency || 'USD').toUpperCase();
  for (const inv of invoices) {
    const cur = (inv.currency || 'USD').toUpperCase();
    addTo(billed, cur, Number(inv.subtotal) || 0);
    // Overage is billed on top of the value, so it does not use up what is left.
    const overage = (c.billingSchedule ?? []).some((r) => r.kind === 'overage' && r.invoiceId && String(r.invoiceId) === String(inv._id));
    if (cur === contractCur && !overage && new Date(inv.issueDate).getTime() >= termStart) billedThisTerm += Number(inv.subtotal) || 0;
    addTo(paid, cur, Math.min(Number(inv.amountPaid) || 0, Number(inv.total) || 0));
  }
  const scheduled = (c.billingSchedule ?? []).filter((r) => r.status === 'scheduled').reduce((s, r) => s + rowAmount(r, c.value), 0);
  return {
    mode: c.billingScheduleMode ?? null,
    overageRate: c.overageRate ?? null,
    hoursSources: { projectIds: (c.hoursProjectIds ?? []).map(String), fromTickets: Boolean(c.hoursFromTickets) },
    rows: (c.billingSchedule ?? []).map((r) => {
      const inv = r.invoiceId ? byId.get(String(r.invoiceId)) : undefined;
      const ms = r.milestoneId ? msById.get(String(r.milestoneId)) : undefined;
      return {
        ...r,
        billedAmount: rowAmount(r, c.value),
        invoice: inv ? { _id: inv._id, number: inv.number, status: inv.status, total: inv.total, amountPaid: inv.amountPaid } : null,
        milestone: ms ? { _id: ms._id, name: ms.name, status: ms.status, done: DONE.test(String(ms.status)) } : null,
      };
    }),
    billedByCurrency: listOf(billed),
    paidByCurrency: listOf(paid),
    /** The term's value less what this term invoiced in the contract's currency (overage aside). */
    billedThisTerm: round2(billedThisTerm),
    remaining: round2((Number(c.value) || 0) - billedThisTerm),
    upcoming: round2(scheduled),
    currency: contractCur,
  };
}

export async function billingViewFor(id: string, workspaceId: string | null | undefined) {
  return billingViewOf(await loadContract(id, workspaceId));
}

export async function setOverageRate(id: string, workspaceId: string | null | undefined, rate: unknown, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const clear = rate === null || rate === '';
  const n = Number(rate);
  if (!clear && (!Number.isFinite(n) || n < 0)) throw new ApiError(400, 'The overage rate must be 0 or more');
  await CrmContract.updateOne({ _id: c._id }, clear ? { $unset: { overageRate: 1 } } : { $set: { overageRate: round2(n) } });
  audit(userId, 'contract.overage_rate_set', c._id, { overageRate: clear ? null : round2(n) });
  return billingViewFor(id, workspaceId);
}

/**
 * Where a retainer's hours come from (AUT-300): the linked project, more projects of the workspace, and time on
 * the issues linked from the contract's support tickets. The burn-down, the contract page and overage all count them.
 */
export async function setHoursSources(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const $set: Record<string, unknown> = {};
  if ('projectIds' in input) {
    const raw = Array.isArray(input.projectIds) ? input.projectIds : [];
    if (raw.length > 20) throw new ApiError(400, 'Hours can come from up to 20 more projects');
    const ids = [...new Set(raw.map((v) => String(v)))].filter((v) => v !== String(c.projectId ?? ''));
    if (ids.some((v) => !mongoose.isValidObjectId(v))) throw new ApiError(400, 'Unknown project');
    const { Project } = await import('../../projects/project.model');
    const found = await Project.countDocuments({ _id: { $in: ids.map(oid) }, taskflowOrganizationId: c.taskflowOrganizationId });
    if (found !== ids.length) throw new ApiError(400, 'Every project must be in this workspace');
    $set.hoursProjectIds = ids.map(oid);
  }
  if ('fromTickets' in input) $set.hoursFromTickets = input.fromTickets === true;
  if (Object.keys($set).length) await CrmContract.updateOne({ _id: c._id }, { $set });
  audit(userId, 'contract.hours_sources_set', c._id, { projects: ($set.hoursProjectIds as unknown[] | undefined)?.length, fromTickets: $set.hoursFromTickets });
  return billingViewFor(id, workspaceId);
}

export type UpcomingContractInvoices = {
  /** Scheduled rows by month (YYYY-MM) and currency; rows already due count in this month. */
  byMonth: Array<{ month: string; currency: string; amount: number; count: number }>;
  /** Rows paid when a project milestone is done, which have no date. */
  onMilestones: Array<{ currency: string; amount: number; count: number }>;
  next: Array<{ contractId: string; title: string; label: string; dueDate: Date; amount: number; currency: string }>;
};

/** Contract invoices still to be made across the workspace's contracts, for the billing dashboard (AUT-300). */
export async function upcomingContractInvoices(orgOid: mongoose.Types.ObjectId, now = new Date(), months = 6): Promise<UpcomingContractInvoices> {
  const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const horizon = addMonthsUtc(thisMonth, months);
  const contracts = await CrmContract.find({ taskflowOrganizationId: orgOid, status: 'active', 'billingSchedule.status': 'scheduled' })
    .select('title value currency billingSchedule')
    .limit(2000)
    .lean();
  const byMonth = new Map<string, { month: string; currency: string; amount: number; count: number }>();
  const onMilestones = new Map<string, { currency: string; amount: number; count: number }>();
  const next: UpcomingContractInvoices['next'] = [];
  for (const c of contracts) {
    const currency = String(c.currency ?? '').toUpperCase();
    for (const r of c.billingSchedule ?? []) {
      if (r.status !== 'scheduled' || r.kind === 'overage') continue;
      const amount = rowAmount(r, c.value);
      if (!(amount > 0)) continue;
      if (r.milestoneId && !r.dueDate) {
        const m = onMilestones.get(currency) ?? { currency, amount: 0, count: 0 };
        m.amount = round2(m.amount + amount);
        m.count++;
        onMilestones.set(currency, m);
        continue;
      }
      if (!r.dueDate) continue;
      const due = new Date(r.dueDate);
      if (due.getTime() >= horizon.getTime()) continue;
      const month = (due.getTime() < thisMonth.getTime() ? thisMonth : due).toISOString().slice(0, 7);
      const key = `${month}|${currency}`;
      const m = byMonth.get(key) ?? { month, currency, amount: 0, count: 0 };
      m.amount = round2(m.amount + amount);
      m.count++;
      byMonth.set(key, m);
      next.push({ contractId: String(c._id), title: c.title, label: r.label, dueDate: due, amount, currency });
    }
  }
  return {
    byMonth: [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month) || a.currency.localeCompare(b.currency)),
    onMilestones: [...onMilestones.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    next: next.sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime()).slice(0, 12),
  };
}

// ── The billing job ──────────────────────────────────────────────────────

/**
 * The CRM account an invoice of the contract goes to. A contract linked only to a customer organisation uses
 * that organisation's account, and one is made for it when it has none (AUT-300); the contract keeps it.
 */
export async function accountFor(
  c: Pick<Contract, 'taskflowOrganizationId' | 'accountId' | 'customerOrgId'> & { _id?: unknown; renewalOwnerId?: unknown }
): Promise<mongoose.Types.ObjectId | null> {
  if (c.accountId) return c.accountId as mongoose.Types.ObjectId;
  if (!c.customerOrgId) return null;
  const org = await CustomerOrg.findOne({ _id: c.customerOrgId, taskflowOrganizationId: c.taskflowOrganizationId }).select('crmAccountId').lean();
  let found: mongoose.Types.ObjectId | null = null;
  if (org?.crmAccountId && (await CrmAccount.exists({ _id: org.crmAccountId, taskflowOrganizationId: c.taskflowOrganizationId }))) {
    found = org.crmAccountId as mongoose.Types.ObjectId;
  }
  if (!found) {
    const account = await CrmAccount.findOne({ taskflowOrganizationId: c.taskflowOrganizationId, customerOrgId: c.customerOrgId }).select('_id').lean();
    found = (account?._id as mongoose.Types.ObjectId | undefined) ?? null;
  }
  if (!found && org) {
    const { syncCrmAccountFromCustomerOrg } = await import('../crmBridge.service');
    const owner = c.renewalOwnerId && mongoose.isValidObjectId(String(c.renewalOwnerId)) ? String(c.renewalOwnerId) : undefined;
    found = oid(await syncCrmAccountFromCustomerOrg(String(c.customerOrgId), String(c.taskflowOrganizationId), owner));
  }
  if (found && c._id) await CrmContract.updateOne({ _id: c._id, accountId: { $in: [null] } }, { $set: { accountId: found } });
  return found;
}

async function tell(c: Contract, title: string, body: string, link: string) {
  const users = await renewalAudience(c);
  await Promise.all(
    users.map((userId) =>
      notifyUser({ userId, eventKey: 'invoice_generated', title, body, link, metadata: { contractId: String(c._id) } }).catch((err) =>
        console.error('contract billing notify failed', err)
      )
    )
  );
}

/** Makes one draft invoice for the contract with the given lines. Numbered and taxed like any other invoice. */
async function draftInvoice(
  c: Contract,
  accountId: mongoose.Types.ObjectId,
  line: { description: string; quantity: number; unitPrice: number; billingType: 'fixed' | 'milestone' | 'retainer' | 'hourly'; periodStart?: Date; periodEnd?: Date; sourceId: string },
  now: Date
) {
  const { nextInvoiceNumber, chooseTaxRule, applyTaxRules, totalsFromLines, resolveBillingCurrency, termsAndDueDate } = await import('../../billing/billing.service');
  // The account's tax rule, else the workspace default; never "whichever comes first" (AUT-149).
  const orgOid = c.taskflowOrganizationId as mongoose.Types.ObjectId;
  const { rule: tax, needsReview } = await chooseTaxRule(orgOid, { accountId });
  // The contract's (else the account's, else the workspace's) currency (AUT-151), in its decimal places (AUT-257).
  const currency = await resolveBillingCurrency(orgOid, { currency: c.currency, accountId });
  const priced = await applyTaxRules(orgOid, [
    {
      description: line.description,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      taxRate: Number(tax?.rate ?? 0),
      amount: roundMoney(line.quantity * line.unitPrice, currency),
      billingType: line.billingType,
      periodStart: line.periodStart,
      periodEnd: line.periodEnd,
      sourceType: 'contract',
      sourceId: line.sourceId,
      taxRuleId: tax?._id ? new mongoose.Types.ObjectId(String(tax._id)) : undefined,
    },
  ], undefined, currency);
  const totals = totalsFromLines(priced.lines, currency);
  const issueDate = now;
  // The workspace's payment terms.
  const { paymentTerms, dueDate } = await termsAndDueDate(orgOid, issueDate);
  for (let attempt = 0; ; attempt++) {
    try {
      return await BillingInvoice.create({
        taskflowOrganizationId: c.taskflowOrganizationId,
        accountId,
        customerOrgId: c.customerOrgId,
        contractId: c._id,
        projectId: c.projectId,
        number: await nextInvoiceNumber(c.taskflowOrganizationId as mongoose.Types.ObjectId),
        status: 'draft',
        issueDate,
        dueDate,
        paymentTerms,
        currency,
        subtotal: totals.subtotal,
        taxTotal: totals.taxTotal,
        total: totals.total,
        amountPaid: 0,
        servicePeriodStart: line.periodStart,
        servicePeriodEnd: line.periodEnd,
        taxCode: tax?.code,
        lines: priced.lines,
        taxBreakdown: priced.taxBreakdown,
        taxNeedsReview: needsReview || undefined,
        notes: `Billed from contract ${c.title}`,
      });
    } catch (err) {
      // Two invoices numbered at once: take the next number.
      const dup = (err as { code?: number }).code === 11000;
      if (!dup || attempt >= 3) throw err;
    }
  }
}

function rowIsDue(r: Row, today: Date, msById: Map<string, { status?: string }>): boolean {
  if (r.status !== 'scheduled' || r.kind === 'overage') return false;
  if (r.milestoneId) return DONE.test(String(msById.get(String(r.milestoneId))?.status ?? ''));
  return Boolean(r.dueDate && startOfUtcDay(new Date(r.dueDate)).getTime() <= today.getTime());
}

export type ContractBillingResult = { invoiced: number; overage: number };

/** Run often (each row is claimed, so it is invoiced once). */
export async function runContractBilling(now = new Date()): Promise<ContractBillingResult> {
  const today = startOfUtcDay(now);
  const result: ContractBillingResult = { invoiced: 0, overage: 0 };

  const scheduled = (await CrmContract.find({ status: { $in: ['active', 'expired'] }, 'billingSchedule.status': 'scheduled' })
    .limit(BATCH)
    .lean()) as unknown as Contract[];
  for (const c of scheduled) {
    const msIds = (c.billingSchedule ?? []).filter((r) => r.status === 'scheduled' && r.milestoneId).map((r) => r.milestoneId) as mongoose.Types.ObjectId[];
    const milestones = msIds.length && c.projectId ? await Milestone.find({ _id: { $in: msIds }, project: c.projectId }).select('status').lean() : [];
    const msById = new Map(milestones.map((m) => [String(m._id), m]));
    for (const r of c.billingSchedule ?? []) {
      if (!rowIsDue(r, today, msById)) continue;
      // An expired contract still bills rows that fell due while it ran.
      if (c.status === 'expired' && !r.milestoneId && c.endDate && r.dueDate && new Date(r.dueDate) > new Date(c.endDate)) continue;
      const accountId = await accountFor(c);
      if (!accountId) {
        if (await claimReminder('invoice_generated', `contract-no-account:${c._id}`)) {
          await tell(c, `Contract billing needs a customer: ${c.title}`, 'The contract has no CRM account or customer organisation, so its scheduled invoices could not be made. Link a customer to the contract.', `/contracts/${c._id}`);
        }
        break;
      }
      const amount = rowAmount(r, c.value);
      if (!(amount > 0)) continue;
      const claimed = await CrmContract.updateOne(
        { _id: c._id, billingSchedule: { $elemMatch: { _id: r._id, status: 'scheduled' } } },
        { $set: { 'billingSchedule.$.status': 'invoicing' } }
      );
      if (!claimed.modifiedCount) continue;
      try {
        const invoice = await draftInvoice(
          c,
          accountId,
          {
            description: `${c.title}: ${r.label}`,
            quantity: 1,
            unitPrice: amount,
            billingType: r.kind === 'milestone' ? 'milestone' : c.kind === 'retainer' || c.kind === 'amc' ? 'retainer' : 'fixed',
            periodStart: r.periodStart,
            periodEnd: r.periodEnd,
            sourceId: String(r._id),
          },
          now
        );
        await CrmContract.updateOne(
          { _id: c._id, 'billingSchedule._id': r._id },
          { $set: { 'billingSchedule.$.status': 'invoiced', 'billingSchedule.$.invoiceId': invoice._id, 'billingSchedule.$.invoicedAt': now, 'billingSchedule.$.amount': amount } }
        );
        result.invoiced++;
        logAudit({ actorType: 'system', actorLabel: 'Contract billing', action: 'contract.invoice_drafted', resourceType: 'crm_contract', resourceId: String(c._id), meta: { rowId: String(r._id), invoiceId: String(invoice._id), number: invoice.number, amount } });
        await tell(c, `Draft invoice ${invoice.number} ready: ${c.title}`, `${r.label} · ${invoice.currency} ${invoice.total}. Review and send it.`, `/billing/invoices/${invoice._id}`);
      } catch (err) {
        await CrmContract.updateOne({ _id: c._id, 'billingSchedule._id': r._id }, { $set: { 'billingSchedule.$.status': 'scheduled' } });
        console.error('[contract billing]', c._id, err);
      }
    }
  }

  result.overage = await billOverage(now);
  return result;
}

/** Hours above the included hours in each finished billing period, at the overage rate (only when one is set). */
async function billOverage(now: Date): Promise<number> {
  const rows = (await CrmContract.find({
    status: { $in: ['active', 'expired'] },
    kind: { $in: ['retainer', 'amc'] },
    hoursIncluded: { $gt: 0 },
    // Hours come from the linked project, more projects, or the contract's tickets (AUT-300).
    $or: [{ projectId: { $exists: true, $ne: null } }, { 'hoursProjectIds.0': { $exists: true } }, { hoursFromTickets: true }],
    overageRate: { $gt: 0 },
  })
    .limit(BATCH)
    .lean()) as unknown as Contract[];
  let made = 0;
  for (const c of rows) {
    const period = currentPeriod(c, now);
    const finished = period.to.getTime() <= now.getTime() ? period : period.first ? null : currentPeriod(c, new Date(period.from.getTime() - 1));
    if (!finished || finished.from.getTime() < startOfUtcDay(new Date(c.startDate)).getTime()) continue;
    if (c.overageCheckedThrough && new Date(c.overageCheckedThrough).getTime() >= finished.from.getTime()) continue;
    // Claim the period first, so it is checked once.
    const claimed = await CrmContract.updateOne(
      { _id: c._id, $or: [{ overageCheckedThrough: { $exists: false } }, { overageCheckedThrough: { $lt: finished.from } }] },
      { $set: { overageCheckedThrough: finished.from } }
    );
    if (!claimed.modifiedCount) continue;
    const used = await hoursUsedFor(c, finished.from);
    const over = Math.round((used.hoursUsed - (Number(c.hoursIncluded) || 0)) * 100) / 100;
    if (!(over > 0)) continue;
    const rate = Number(c.overageRate) || 0;
    const accountId = await accountFor(c);
    if (!accountId || !(rate > 0)) continue;
    const periodEnd = new Date(finished.to.getTime() - DAY);
    const rowId = new mongoose.Types.ObjectId();
    try {
      const invoice = await draftInvoice(
        c,
        accountId,
        {
          description: `${c.title}: ${over}h over the ${c.hoursIncluded}h included (${fmt(finished.from)} to ${fmt(periodEnd)})`,
          quantity: over,
          unitPrice: rate,
          billingType: 'hourly',
          periodStart: finished.from,
          periodEnd,
          sourceId: String(rowId),
        },
        now
      );
      await CrmContract.updateOne(
        { _id: c._id },
        {
          $push: {
            billingSchedule: {
              _id: rowId,
              kind: 'overage',
              label: `Hours over included, ${fmt(finished.from)} to ${fmt(periodEnd)}`,
              amount: round2(over * rate),
              hours: over,
              rate,
              periodStart: finished.from,
              periodEnd,
              status: 'invoiced',
              invoiceId: invoice._id,
              invoicedAt: now,
            },
          },
        }
      );
      made++;
      logAudit({ actorType: 'system', actorLabel: 'Contract billing', action: 'contract.overage_invoiced', resourceType: 'crm_contract', resourceId: String(c._id), meta: { invoiceId: String(invoice._id), hours: over, rate } });
      await tell(c, `Overage invoice ${invoice.number} ready: ${c.title}`, `${over}h over the included hours · ${invoice.currency} ${invoice.total}. Review and send it.`, `/billing/invoices/${invoice._id}`);
    } catch (err) {
      // Let the next run try this period again.
      await CrmContract.updateOne({ _id: c._id, overageCheckedThrough: finished.from }, c.overageCheckedThrough ? { $set: { overageCheckedThrough: c.overageCheckedThrough } } : { $unset: { overageCheckedThrough: 1 } });
      console.error('[contract overage]', c._id, err);
    }
  }
  return made;
}
