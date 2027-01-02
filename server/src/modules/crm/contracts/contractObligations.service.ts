/**
 * Contract obligations and SLA credits (AUT-143).
 *
 * Obligations: what each side promised (our monthly status report, the customer's test data by a date), each
 * with a due date that may repeat, an owner and an evidence link. One is upcoming until its due date, done once
 * met, and missed after it; the owner (else the account managers) gets a reminder a few days before and an alert
 * when it is missed. A "status report" obligation is ticked by a status report published for the contract's
 * project around its due date.
 *
 * SLA credits: rules like "resolution breach on an urgent ticket gives 5% of the monthly fee back", capped at a
 * share of the fee. The monthly SLA report lists the contract's tickets whose response or resolution was due that
 * month, which of them breached, and the credit. Finance records the credit for an ended month, then gives it as
 * a credit note on a sent invoice or as a line on the next draft invoice, or waives it with a reason.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import {
  CrmContract,
  type ICrmContract,
  type ICrmContractObligation,
  type ICrmContractSlaCredit,
  type ICrmContractSlaCreditRule,
} from '../models/crmContract.model';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { addMonthsUtc, startOfUtcDay } from './contractLifecycle.service';
import { renewalAudience } from './contractRenewals.service';

type Contract = ICrmContract & { _id: mongoose.Types.ObjectId };
type Obligation = ICrmContractObligation;

const DAY = 24 * 60 * 60 * 1000;
const REMIND_DAYS = 3;
const MAX_OBLIGATIONS = 50;
const MAX_RULES = 20;
const BATCH = 200;
const PERIOD_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, annual: 12 };
const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
const BREACHES = ['first_response', 'resolution'] as const;
const CREDIT_NOTE = TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS.CREDIT_NOTE.MANAGE;

const round2 = (n: number) => Math.round(n * 100) / 100;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const validId = (v: unknown) => v != null && mongoose.isValidObjectId(String(v));

function audit(userId: string | undefined, action: string, id: unknown, meta: Record<string, unknown>): void {
  logAudit({ userId, action, resourceType: 'crm_contract', resourceId: String(id), meta });
}

async function loadContract(id: string, workspaceId: string | null | undefined): Promise<Contract> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Contract not found');
  const c = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c) throw new ApiError(404, 'Contract not found');
  return c as unknown as Contract;
}

// ── Obligations ──────────────────────────────────────────────────────────

export type ObligationState = 'upcoming' | 'due_soon' | 'missed' | 'done' | 'cancelled';

export function obligationState(o: Pick<Obligation, 'status' | 'dueDate'>, now = new Date()): ObligationState {
  if (o.status === 'done' || o.status === 'cancelled') return o.status;
  const due = startOfUtcDay(new Date(o.dueDate)).getTime();
  const today = startOfUtcDay(now).getTime();
  if (due < today) return 'missed';
  return due - today <= REMIND_DAYS * DAY ? 'due_soon' : 'upcoming';
}

/** The next due date after `due` for a repeating obligation; null for a one-off. */
export function nextDue(due: Date, recurrence: string): Date | null {
  const months = PERIOD_MONTHS[recurrence];
  return months ? addMonthsUtc(startOfUtcDay(new Date(due)), months) : null;
}

function obligationView(o: Obligation, now = new Date()) {
  return {
    _id: String(o._id),
    title: o.title,
    party: o.party,
    kind: o.kind ?? 'other',
    recurrence: o.recurrence ?? 'once',
    dueDate: o.dueDate,
    ownerId: o.ownerId ? String(o.ownerId) : null,
    evidenceUrl: o.evidenceUrl ?? null,
    status: o.status,
    state: obligationState(o, now),
    history: (o.history ?? []).slice(-12),
  };
}

function asDate(v: unknown): Date | null {
  if (v == null || v === '') return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : startOfUtcDay(d);
}

function evidence(v: unknown): string | undefined {
  const s = String(v ?? '').trim();
  if (!s) return undefined;
  // A link to a document, report or issue: a path in the app or an http(s) address.
  if (!/^(https?:\/\/|\/)[^\s]*$/i.test(s) || s.startsWith('//')) throw new ApiError(400, 'The evidence link must be a web address or a link in the app');
  return s.slice(0, 1000);
}

/** Replaces the list. Rows with an _id keep their history and reminders; new rows start open. */
export async function setObligations(id: string, workspaceId: string | null | undefined, input: unknown, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const rows = (input as { obligations?: unknown })?.obligations;
  if (!Array.isArray(rows)) throw new ApiError(400, 'Send the obligations as a list');
  if (rows.length > MAX_OBLIGATIONS) throw new ApiError(400, `A contract can have up to ${MAX_OBLIGATIONS} obligations`);
  const existing = new Map((c.obligations ?? []).map((o) => [String(o._id), o]));
  const owners = new Set<string>();
  const next: Obligation[] = rows.map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const title = String(r.title ?? '').trim();
    if (!title) throw new ApiError(400, `Obligation ${i + 1} needs a title`);
    const party = r.party === 'customer' ? 'customer' : r.party === 'us' ? 'us' : null;
    if (!party) throw new ApiError(400, `Say who owes "${title}": us or the customer`);
    const recurrence = String(r.recurrence ?? 'once');
    if (!['once', 'monthly', 'quarterly', 'annual'].includes(recurrence)) throw new ApiError(400, `Unknown repeat for "${title}"`);
    const dueDate = asDate(r.dueDate);
    if (!dueDate) throw new ApiError(400, `"${title}" needs a due date`);
    const kind = r.kind === 'status_report' ? 'status_report' : r.kind === 'offboarding' ? 'offboarding' : 'other';
    if (kind === 'status_report' && party !== 'us') throw new ApiError(400, 'A status report obligation is one we owe');
    let ownerId: mongoose.Types.ObjectId | undefined;
    if (r.ownerId != null && r.ownerId !== '') {
      if (!validId(r.ownerId)) throw new ApiError(400, `Unknown owner for "${title}"`);
      ownerId = oid(r.ownerId);
      owners.add(String(ownerId));
    }
    const prior = r._id != null ? existing.get(String(r._id)) : undefined;
    const status = r.status === 'cancelled' ? 'cancelled' : prior?.status === 'done' && prior.dueDate.getTime() === dueDate.getTime() ? 'done' : 'open';
    const sameDue = prior && new Date(prior.dueDate).getTime() === dueDate.getTime();
    return {
      _id: prior?._id ?? new mongoose.Types.ObjectId(),
      title: title.slice(0, 200),
      party,
      kind,
      recurrence: recurrence as Obligation['recurrence'],
      dueDate,
      ownerId,
      evidenceUrl: evidence(r.evidenceUrl),
      status,
      remindedFor: sameDue ? prior!.remindedFor : undefined,
      missedAlertFor: sameDue ? prior!.missedAlertFor : undefined,
      history: prior?.history ?? [],
    } as Obligation;
  });
  if (owners.size) {
    const members = await OrganizationMember.countDocuments({ organization: c.taskflowOrganizationId, user: { $in: [...owners].map(oid) }, status: 'active' });
    if (members !== owners.size) throw new ApiError(400, 'Every owner must be an active member of this workspace');
  }
  await CrmContract.updateOne({ _id: c._id }, { $set: { obligations: next } });
  audit(userId, 'contract.obligations_set', c._id, { count: next.length });
  return obligationsFor(id, workspaceId);
}

/** Marks the current occurrence done: a one-off closes, a repeating one moves to its next due date. */
export async function markObligationDone(id: string, workspaceId: string | null | undefined, obligationId: string, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const o = (c.obligations ?? []).find((x) => String(x._id) === obligationId);
  if (!o) throw new ApiError(404, 'Obligation not found');
  if (o.status !== 'open') throw new ApiError(409, `This obligation is already ${o.status}`);
  const entry = {
    dueDate: o.dueDate,
    outcome: 'done' as const,
    at: new Date(),
    by: userId && validId(userId) ? oid(userId) : undefined,
    evidenceUrl: evidence(input.evidenceUrl) ?? o.evidenceUrl,
    note: input.note ? String(input.note).trim().slice(0, 1000) : undefined,
  };
  const done = await completeOccurrence(c._id, o, entry);
  if (!done) throw new ApiError(409, 'The obligation changed meanwhile. Reload and try again');
  audit(userId, 'contract.obligation_done', c._id, { obligation: o.title, dueDate: o.dueDate });
  return obligationsFor(id, workspaceId);
}

/** Records one occurrence (done or missed) once, keyed on the due date it was for. */
async function completeOccurrence(contractId: mongoose.Types.ObjectId, o: Obligation, entry: Obligation['history'][number]): Promise<boolean> {
  const next = nextDue(o.dueDate, o.recurrence);
  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  if (next) {
    set['obligations.$.dueDate'] = next;
    unset['obligations.$.remindedFor'] = 1;
    unset['obligations.$.missedAlertFor'] = 1;
  } else if (entry.outcome === 'done') {
    set['obligations.$.status'] = 'done';
  } else {
    // A missed one-off stays open (it can still be met late); the alert goes once.
    set['obligations.$.missedAlertFor'] = o.dueDate;
  }
  const r = await CrmContract.updateOne(
    { _id: contractId, obligations: { $elemMatch: { _id: o._id, status: 'open', dueDate: o.dueDate } } },
    { $set: set, $push: { 'obligations.$.history': entry }, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
  );
  return r.modifiedCount === 1;
}

// ── SLA credit rules and the monthly report ───────────────────────────────

export async function setSlaCreditRules(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const raw = input.rules;
  if (!Array.isArray(raw)) throw new ApiError(400, 'Send the credit rules as a list');
  if (raw.length > MAX_RULES) throw new ApiError(400, `Up to ${MAX_RULES} credit rules`);
  const seen = new Set<string>();
  const rules: ICrmContractSlaCreditRule[] = raw.map((r: Record<string, unknown>) => {
    const priority = String(r?.priority ?? '') as ICrmContractSlaCreditRule['priority'];
    const breach = String(r?.breach ?? '') as ICrmContractSlaCreditRule['breach'];
    if (!PRIORITIES.includes(priority)) throw new ApiError(400, 'Each rule needs a ticket priority: low, medium, high or urgent');
    if (!BREACHES.includes(breach)) throw new ApiError(400, 'Each rule needs a breach: first response or resolution');
    const percent = Number(r?.percent);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) throw new ApiError(400, 'A credit is more than 0 and at most 100 percent of the monthly fee');
    const key = `${priority}:${breach}`;
    if (seen.has(key)) throw new ApiError(400, `There are two rules for ${priority} ${breach.replace('_', ' ')} breaches`);
    seen.add(key);
    return { priority, breach, percent: round2(percent) };
  });
  const set: Record<string, unknown> = { slaCreditRules: rules };
  const unset: Record<string, 1> = {};
  for (const [field, max] of [['slaCreditCapPercent', 100], ['slaMonthlyFee', Number.MAX_SAFE_INTEGER], ['sloCreditPercent', 100]] as const) {
    const v = input[field];
    if (v === null || v === '') unset[field] = 1;
    else if (v !== undefined) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > max)
        throw new ApiError(400, field === 'slaCreditCapPercent' ? 'The cap is between 0 and 100 percent' : field === 'sloCreditPercent' ? 'The credit for a missed SLO is between 0 and 100 percent' : 'The monthly fee must be 0 or more');
      set[field] = round2(n);
    }
  }
  await CrmContract.updateOne({ _id: c._id }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  audit(userId, 'contract.sla_credit_rules_set', c._id, { rules, cap: set.slaCreditCapPercent ?? null, monthlyFee: set.slaMonthlyFee ?? null, sloCreditPercent: set.sloCreditPercent ?? null });
  return obligationsFor(id, workspaceId);
}

/** The fee credits are a share of: the set monthly fee, else the term's value over its months. */
export function monthlyFeeOf(c: Pick<ICrmContract, 'slaMonthlyFee' | 'value' | 'startDate' | 'endDate' | 'billingCycle'>): number {
  if (c.slaMonthlyFee != null) return round2(c.slaMonthlyFee);
  const value = Number(c.value) || 0;
  if (c.startDate && c.endDate) {
    const s = new Date(c.startDate);
    const e = new Date(new Date(c.endDate).getTime() + DAY);
    const months = Math.max(1, Math.round((e.getUTCFullYear() - s.getUTCFullYear()) * 12 + (e.getUTCMonth() - s.getUTCMonth()) + (e.getUTCDate() - s.getUTCDate()) / 30));
    return round2(value / months);
  }
  const perCycle = PERIOD_MONTHS[c.billingCycle ?? ''];
  return perCycle ? round2(value / perCycle) : 0;
}

export function monthRange(month: string): { from: Date; to: Date } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  const mm = m ? Number(m[2]) : 0;
  if (!m || mm < 1 || mm > 12) throw new ApiError(400, 'Give the month as YYYY-MM');
  const from = new Date(Date.UTC(Number(m[1]), mm - 1, 1));
  return { from, to: addMonthsUtc(from, 1) };
}

export const monthOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

type Breach = { ticketId: string; subject: string; priority: string; breach: 'first_response' | 'resolution'; dueAt: Date; metAt: Date | null; percent: number };

/** Whether a due time was missed: met after it, or not met and already past. */
function missed(due: Date | null | undefined, met: Date | null | undefined, now: Date): boolean {
  if (!due) return false;
  return met ? new Date(met).getTime() > new Date(due).getTime() : new Date(due).getTime() < now.getTime();
}

export async function slaReportOf(c: Contract, month: string, now = new Date()) {
  const { from, to } = monthRange(month);
  const inMonth = { $gte: from, $lt: to };
  const tickets = await ServiceTicket.find({
    taskflowOrganizationId: c.taskflowOrganizationId,
    contractId: c._id,
    $or: [{ firstResponseDueAt: inMonth }, { resolutionDueAt: inMonth }],
  })
    .select('subject priority firstResponseDueAt firstRespondedAt resolutionDueAt resolvedAt')
    .limit(2000)
    .lean();
  const rules = new Map((c.slaCreditRules ?? []).map((r) => [`${r.priority}:${r.breach}`, r.percent]));
  const breaches: Breach[] = [];
  const inside = (d?: Date | null) => Boolean(d && d >= from && d < to);
  for (const t of tickets) {
    const checks: Array<[Breach['breach'], Date | undefined, Date | undefined]> = [
      ['first_response', t.firstResponseDueAt, t.firstRespondedAt],
      ['resolution', t.resolutionDueAt, t.resolvedAt],
    ];
    for (const [breach, due, met] of checks) {
      if (!due || !inside(new Date(due)) || !missed(due, met, now)) continue;
      breaches.push({
        ticketId: String(t._id),
        subject: t.subject,
        priority: t.priority,
        breach,
        dueAt: due,
        metAt: met ?? null,
        percent: rules.get(`${t.priority}:${breach}`) ?? 0,
      });
    }
  }
  // Monitor SLOs of the account's projects that missed their target this month (AUT-431).
  const sloPercent = c.sloCreditPercent ?? 0;
  const sloBreaches = c.accountId
    ? (
        await import('../../monitor/slo.service')
          .then((m) => m.sloBreachesForAccount(c.taskflowOrganizationId, c.accountId, month, now))
          .catch(() => [] as Array<{ sloId: string; name: string; project: string; objective: string; target: number; value: number }>)
      ).map((b) => ({ ...b, percent: sloPercent }))
    : [];
  const percent = round2(breaches.reduce((s, b) => s + b.percent, 0) + sloBreaches.reduce((s, b) => s + b.percent, 0));
  const cap = c.slaCreditCapPercent ?? null;
  const cappedPercent = cap != null ? Math.min(percent, cap) : Math.min(percent, 100);
  const monthlyFee = monthlyFeeOf(c);
  const credit = (c.slaCredits ?? []).find((x) => x.month === month) ?? null;
  return {
    month,
    from,
    to,
    ended: to.getTime() <= now.getTime(),
    tickets: tickets.length,
    breaches: breaches.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime()),
    sloBreaches,
    percent,
    cap,
    cappedPercent: round2(cappedPercent),
    monthlyFee,
    amount: round2((monthlyFee * cappedPercent) / 100),
    currency: (c.currency || 'USD').toUpperCase(),
    credit: credit ? creditView(credit) : null,
  };
}

function creditView(x: ICrmContractSlaCredit) {
  return {
    _id: String(x._id),
    month: x.month,
    breaches: x.breaches,
    percent: x.percent,
    amount: x.amount,
    currency: x.currency,
    status: x.status,
    appliedAs: x.appliedAs ?? null,
    invoiceId: x.invoiceId ? String(x.invoiceId) : null,
    reason: x.reason ?? null,
    recordedAt: x.recordedAt,
    decidedAt: x.decidedAt ?? null,
  };
}

export async function slaReportFor(id: string, workspaceId: string | null | undefined, month?: string) {
  const c = await loadContract(id, workspaceId);
  return slaReportOf(c, month || monthOf(new Date()));
}

/** Everything on the contract's obligations panel. */
export async function obligationsFor(id: string, workspaceId: string | null | undefined) {
  const c = await loadContract(id, workspaceId);
  const now = new Date();
  return {
    obligations: (c.obligations ?? []).map((o) => obligationView(o, now)),
    slaCreditRules: c.slaCreditRules ?? [],
    slaCreditCapPercent: c.slaCreditCapPercent ?? null,
    sloCreditPercent: c.sloCreditPercent ?? null,
    slaMonthlyFee: c.slaMonthlyFee ?? null,
    monthlyFee: monthlyFeeOf(c),
    currency: (c.currency || 'USD').toUpperCase(),
    slaCredits: (c.slaCredits ?? []).map(creditView).reverse(),
    // Every sent invoice of the contract can take a credit note, not only scheduled ones (AUT-303).
    invoices: (
      await BillingInvoice.find({ taskflowOrganizationId: c.taskflowOrganizationId, contractId: c._id, status: { $in: ['sent', 'overdue', 'paid'] } })
        .select('number status total currency issueDate')
        .sort({ issueDate: -1 })
        .limit(50)
        .lean()
    ).map((i) => ({ _id: String(i._id), number: i.number, status: i.status, total: i.total, currency: i.currency, issueDate: i.issueDate })),
  };
}

/** Records (or refreshes, while still owed) the credit for an ended month. */
export async function recordSlaCredit(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const month = String(input.month ?? '');
  const report = await slaReportOf(c, month);
  if (!report.ended) throw new ApiError(400, `${month} hasn't ended yet, so its credit can't be recorded`);
  const prior = (c.slaCredits ?? []).find((x) => x.month === month);
  if (prior && prior.status !== 'owed') throw new ApiError(409, `The credit for ${month} is already ${prior.status}`);
  if (!(report.amount > 0)) throw new ApiError(400, `No service credit is owed for ${month}`);
  const fields = {
    breaches: report.breaches.length + report.sloBreaches.filter((b) => b.percent > 0).length,
    percent: report.cappedPercent,
    amount: report.amount,
    currency: report.currency,
    recordedAt: new Date(),
    recordedBy: userId && validId(userId) ? oid(userId) : undefined,
  };
  if (prior) {
    const r = await CrmContract.updateOne(
      { _id: c._id, slaCredits: { $elemMatch: { _id: prior._id, status: 'owed' } } },
      { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`slaCredits.$.${k}`, v])) }
    );
    if (!r.modifiedCount) throw new ApiError(409, 'The credit changed meanwhile. Reload and try again');
  } else {
    const r = await CrmContract.updateOne(
      { _id: c._id, 'slaCredits.month': { $ne: month } },
      { $push: { slaCredits: { _id: new mongoose.Types.ObjectId(), month, status: 'owed', ...fields } } }
    );
    if (!r.modifiedCount) throw new ApiError(409, `The credit for ${month} was just recorded. Reload to see it`);
  }
  audit(userId, 'contract.sla_credit_recorded', c._id, { month, amount: report.amount, percent: report.cappedPercent, breaches: report.breaches.length });
  return obligationsFor(id, workspaceId);
}

type Actor = { id?: string; permissions?: string[] };

/** Claims an owed credit for one decision, so it is given once. */
async function claimCredit(c: Contract, creditId: string, set: Record<string, unknown>) {
  const credit = (c.slaCredits ?? []).find((x) => String(x._id) === creditId);
  if (!credit) throw new ApiError(404, 'Credit not found');
  if (credit.status !== 'owed') throw new ApiError(409, `This credit is already ${credit.status}`);
  const r = await CrmContract.updateOne(
    { _id: c._id, slaCredits: { $elemMatch: { _id: credit._id, status: 'owed' } } },
    { $set: Object.fromEntries(Object.entries({ ...set, decidedAt: new Date() }).map(([k, v]) => [`slaCredits.$.${k}`, v])) }
  );
  if (!r.modifiedCount) throw new ApiError(409, 'This credit was just decided. Reload to see it');
  return credit;
}

async function releaseCredit(contractId: mongoose.Types.ObjectId, creditId: mongoose.Types.ObjectId) {
  await CrmContract.updateOne(
    { _id: contractId, 'slaCredits._id': creditId },
    { $set: { 'slaCredits.$.status': 'owed' }, $unset: { 'slaCredits.$.appliedAs': 1, 'slaCredits.$.invoiceId': 1, 'slaCredits.$.decidedAt': 1, 'slaCredits.$.decidedBy': 1 } }
  );
}

/**
 * Gives an owed credit: as a credit note on one of the contract's sent invoices (needs the credit note right),
 * or as a negative line on the contract's latest draft invoice.
 */
export async function applySlaCredit(id: string, workspaceId: string | null | undefined, creditId: string, input: Record<string, unknown>, actor: Actor) {
  const c = await loadContract(id, workspaceId);
  const as = input.as;
  if (as !== 'credit_note' && as !== 'next_invoice') throw new ApiError(400, 'Give the credit as a credit note or on the next invoice');
  const by = actor.id && validId(actor.id) ? oid(actor.id) : undefined;

  if (as === 'credit_note') {
    if (!userHasPermission(actor.permissions ?? [], CREDIT_NOTE)) throw new ApiError(403, 'Issuing a credit note needs the credit note permission');
    if (!validId(input.invoiceId)) throw new ApiError(400, 'Choose the invoice to credit');
    const invoice = await BillingInvoice.findOne({ _id: input.invoiceId, taskflowOrganizationId: c.taskflowOrganizationId, contractId: c._id }).select('_id currency').lean();
    if (!invoice) throw new ApiError(404, 'That invoice is not one of this contract’s');
    const credit = await claimCredit(c, creditId, { status: 'applied', appliedAs: 'credit_note', invoiceId: invoice._id, decidedBy: by });
    if ((invoice.currency || 'USD').toUpperCase() !== credit.currency) {
      await releaseCredit(c._id, credit._id);
      throw new ApiError(400, `The invoice is in ${invoice.currency}, the credit in ${credit.currency}`);
    }
    try {
      const { createCreditNote } = await import('../../ledger/payables.service');
      const cn = await createCreditNote(String(c.taskflowOrganizationId), { invoiceId: String(invoice._id), amount: credit.amount, reason: `SLA service credit for ${credit.month} (${c.title})` }, actor.id!);
      await CrmContract.updateOne({ _id: c._id, 'slaCredits._id': credit._id }, { $set: { 'slaCredits.$.creditNoteId': (cn as { _id: unknown })._id } });
    } catch (err) {
      await releaseCredit(c._id, credit._id);
      throw err;
    }
    audit(actor.id, 'contract.sla_credit_applied', c._id, { month: credit.month, amount: credit.amount, as, invoiceId: String(invoice._id) });
    return obligationsFor(id, workspaceId);
  }

  const draft = await BillingInvoice.findOne({ taskflowOrganizationId: c.taskflowOrganizationId, contractId: c._id, status: 'draft' }).sort({ issueDate: -1 });
  if (!draft) throw new ApiError(409, 'This contract has no draft invoice yet. Give the credit once the next invoice is drafted, or as a credit note');
  const credit = await claimCredit(c, creditId, { status: 'applied', appliedAs: 'next_invoice', invoiceId: draft._id, decidedBy: by });
  try {
    if ((draft.currency || 'USD').toUpperCase() !== credit.currency) throw new ApiError(400, `The draft invoice is in ${draft.currency}, the credit in ${credit.currency}`);
    const lines = draft.lines ?? [];
    const taxRate = Number(lines[0]?.taxRate ?? 0);
    const subtotalBefore = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
    if (credit.amount > subtotalBefore + 0.001) throw new ApiError(400, 'The credit is more than the draft invoice. Give it as a credit note instead');
    draft.lines.push({
      description: `SLA service credit for ${credit.month}`,
      quantity: 1,
      unitPrice: -credit.amount,
      taxRate,
      amount: -credit.amount,
      billingType: 'fixed',
      sourceType: 'contract',
      sourceId: String(credit._id),
    } as never);
    const subtotal = round2(draft.lines.reduce((s, l) => s + (Number(l.amount) || 0), 0));
    const taxTotal = round2(draft.lines.reduce((s, l) => s + (Number(l.amount) || 0) * ((Number(l.taxRate) || 0) / 100), 0));
    draft.subtotal = subtotal;
    draft.taxTotal = taxTotal;
    draft.total = round2(subtotal + taxTotal);
    await draft.save();
  } catch (err) {
    await releaseCredit(c._id, credit._id);
    throw err;
  }
  audit(actor.id, 'contract.sla_credit_applied', c._id, { month: credit.month, amount: credit.amount, as, invoiceId: String(draft._id) });
  return obligationsFor(id, workspaceId);
}

export async function waiveSlaCredit(id: string, workspaceId: string | null | undefined, creditId: string, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give a reason for waiving the credit');
  const credit = await claimCredit(c, creditId, { status: 'waived', reason: reason.slice(0, 1000), decidedBy: userId && validId(userId) ? oid(userId) : undefined });
  audit(userId, 'contract.sla_credit_waived', c._id, { month: credit.month, amount: credit.amount, reason });
  return obligationsFor(id, workspaceId);
}

// ── The obligations job ──────────────────────────────────────────────────

async function tell(c: Contract, o: Obligation, title: string, body: string) {
  const users = o.ownerId ? [String(o.ownerId)] : await renewalAudience(c);
  await Promise.all(
    users.map((userId) =>
      notifyUser({ userId, eventKey: 'contract_renewal_due', title, body, link: `/contracts/${String(c._id)}`, metadata: { contractId: String(c._id), obligationId: String(o._id) } }).catch(
        (err) => console.error('contract obligation notify failed', err)
      )
    )
  );
}

const dayText = (d: Date) => new Date(d).toISOString().slice(0, 10);

/** A published status report of the contract's project within the obligation's period ticks it. */
async function statusReportFor(c: Contract, o: Obligation): Promise<{ _id: unknown } | null> {
  if (o.kind !== 'status_report' || !c.projectId) return null;
  const due = startOfUtcDay(new Date(o.dueDate));
  const months = PERIOD_MONTHS[o.recurrence] ?? 1;
  const windowStart = addMonthsUtc(due, -months);
  const { ProjectStatusReport } = await import('../../projects/statusReports.service');
  return ProjectStatusReport.findOne({ project: c.projectId, publishedAt: { $gte: windowStart, $lt: new Date(due.getTime() + DAY) } })
    .select('_id')
    .lean();
}

export type ObligationRunResult = { reminded: number; missed: number; ticked: number };

/** Run hourly: ticks status report obligations, reminds owners a few days ahead, and alerts once when missed. */
export async function runObligationAlerts(now = new Date()): Promise<ObligationRunResult> {
  const result: ObligationRunResult = { reminded: 0, missed: 0, ticked: 0 };
  const today = startOfUtcDay(now);
  const horizon = new Date(today.getTime() + (REMIND_DAYS + 1) * DAY);
  const contracts = (await CrmContract.find({ status: 'active', obligations: { $elemMatch: { status: 'open', dueDate: { $lt: horizon } } } })
    .limit(BATCH)
    .lean()) as unknown as Contract[];
  for (const c of contracts) {
    for (const o of c.obligations ?? []) {
      if (o.status !== 'open' || new Date(o.dueDate) >= horizon) continue;
      const report = await statusReportFor(c, o);
      if (report) {
        const link = `/projects/${String(c.projectId)}/status-reports`;
        if (await completeOccurrence(c._id, o, { dueDate: o.dueDate, outcome: 'done', at: now, evidenceUrl: link, note: 'Status report published' })) result.ticked += 1;
        continue;
      }
      const due = startOfUtcDay(new Date(o.dueDate));
      if (due < today) {
        if (o.missedAlertFor && new Date(o.missedAlertFor).getTime() === new Date(o.dueDate).getTime()) continue;
        if (!(await completeOccurrence(c._id, o, { dueDate: o.dueDate, outcome: 'missed', at: now }))) continue;
        result.missed += 1;
        const who = o.party === 'us' ? 'We' : 'The customer';
        await tell(c, o, `Missed: ${o.title} (${c.title})`, `${who} owed "${o.title}" by ${dayText(o.dueDate)} under ${c.title}, and it isn't marked done.`);
        continue;
      }
      if (o.remindedFor && new Date(o.remindedFor).getTime() === new Date(o.dueDate).getTime()) continue;
      const claimed = await CrmContract.updateOne(
        { _id: c._id, obligations: { $elemMatch: { _id: o._id, status: 'open', dueDate: o.dueDate, remindedFor: { $ne: o.dueDate } } } },
        { $set: { 'obligations.$.remindedFor': o.dueDate } }
      );
      if (!claimed.modifiedCount) continue;
      result.reminded += 1;
      await tell(c, o, `Due ${dayText(o.dueDate)}: ${o.title}`, `"${o.title}" is due under ${c.title} on ${dayText(o.dueDate)}${o.party === 'customer' ? ' from the customer' : ''}.`);
    }
  }
  return result;
}

// ── Service credits at month end (AUT-303) ────────────────────────────────

/** Finance: people who may issue credit notes, else whoever looks after the contract. */
async function financeAudience(c: Contract): Promise<string[]> {
  const { usersWithPermission } = await import('../../auth/usersWithPermission');
  const ids = await usersWithPermission(CREDIT_NOTE, String(c.taskflowOrganizationId)).catch(() => [] as string[]);
  const members = ids.length
    ? await OrganizationMember.find({ organization: c.taskflowOrganizationId, user: { $in: ids.filter(validId).map(oid) }, status: 'active' }).select('user').lean()
    : [];
  const finance = members.map((m) => String(m.user));
  return finance.length ? finance : renewalAudience(c);
}

export type CreditRunResult = { recorded: number };

/**
 * Run daily: once a month has ended, each contract with SLA credit rules gets the credit it owes for that month
 * recorded (as owed, for finance to give or waive), and finance is told. Each contract and month is checked once.
 */
export async function recordOwedSlaCredits(now = new Date()): Promise<CreditRunResult> {
  const { claimReminder } = await import('../../reminders/reminderLog.model');
  const month = monthOf(addMonthsUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), -1));
  const { from, to } = monthRange(month);
  const contracts = (await CrmContract.find({
    status: { $in: ['active', 'expired'] },
    'slaCreditRules.0': { $exists: true },
    startDate: { $lt: to },
    $or: [{ endDate: { $exists: false } }, { endDate: null }, { endDate: { $gte: from } }],
    'slaCredits.month': { $ne: month },
  })
    .limit(BATCH)
    .lean()) as unknown as Contract[];
  let recorded = 0;
  for (const c of contracts) {
    if (!(await claimReminder('sla_credit_month', `${String(c._id)}:${month}`))) continue;
    const report = await slaReportOf(c, month, now);
    if (!(report.amount > 0)) continue;
    const r = await CrmContract.updateOne(
      { _id: c._id, 'slaCredits.month': { $ne: month } },
      {
        $push: {
          slaCredits: {
            _id: new mongoose.Types.ObjectId(),
            month,
            status: 'owed',
            breaches: report.breaches.length + report.sloBreaches.filter((b) => b.percent > 0).length,
            percent: report.cappedPercent,
            amount: report.amount,
            currency: report.currency,
            recordedAt: now,
          },
        },
      }
    );
    if (!r.modifiedCount) continue;
    recorded += 1;
    logAudit({ actorType: 'system', actorLabel: 'Service credits', action: 'contract.sla_credit_recorded', resourceType: 'crm_contract', resourceId: String(c._id), meta: { month, amount: report.amount, percent: report.cappedPercent, breaches: report.breaches.length } });
    const users = await financeAudience(c);
    await Promise.all(
      users.map((userId) =>
        notifyUser({
          userId,
          eventKey: 'invoice_generated',
          title: `Service credit owed: ${c.title}`,
          body: `${report.breaches.length} SLA breach${report.breaches.length === 1 ? '' : 'es'} in ${month}: ${report.currency} ${report.amount} (${report.cappedPercent}% of the monthly fee) is owed. Give it as a credit note or on the next invoice, or waive it.`,
          link: `/contracts/${String(c._id)}`,
          metadata: { contractId: String(c._id), month },
        }).catch((err) => console.error('service credit notify failed', err))
      )
    );
  }
  return { recorded };
}

// ── Customer portal ──────────────────────────────────────────────────────

/** How many months of SLA reports the portal shows (AUT-303). */
export const PORTAL_SLA_MONTHS = 12;

/** The months the portal shows a report for, oldest first: up to a year back, not before the contract started. */
export function portalSlaMonths(c: Pick<ICrmContract, 'startDate'>, now = new Date(), count = PORTAL_SLA_MONTHS): string[] {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const start = c.startDate ? new Date(Date.UTC(new Date(c.startDate).getUTCFullYear(), new Date(c.startDate).getUTCMonth(), 1)) : null;
  const months: string[] = [];
  for (let k = count - 1; k >= 0; k--) {
    const m = addMonthsUtc(first, -k);
    if (start && m.getTime() < start.getTime()) continue;
    months.push(monthOf(m));
  }
  return months.length ? months : [monthOf(first)];
}

/** What the customer sees: obligations without owners or links, and the SLA report of each month of the past year. */
export async function portalObligationsAndSla(c: Contract, now = new Date()) {
  const reports = await Promise.all(portalSlaMonths(c, now).map((m) => slaReportOf(c, m, now)));
  return {
    obligations: (c.obligations ?? [])
      .filter((o) => o.status !== 'cancelled')
      .map((o) => ({ _id: String(o._id), title: o.title, party: o.party, recurrence: o.recurrence ?? 'once', dueDate: o.dueDate, state: obligationState(o, now) })),
    slaReports: reports.map((r) => ({
      month: r.month,
      ended: r.ended,
      tickets: r.tickets,
      breaches: r.breaches.map((b) => ({ subject: b.subject, priority: b.priority, breach: b.breach, dueAt: b.dueAt, metAt: b.metAt })),
      sloBreaches: r.sloBreaches.map((b) => ({ name: b.name, objective: b.objective, target: b.target, value: b.value })),
      creditPercent: r.cappedPercent,
      creditAmount: r.amount,
      currency: r.currency,
      creditStatus: r.credit?.status ?? null,
    })),
  };
}
