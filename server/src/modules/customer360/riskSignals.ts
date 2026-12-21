/** What the risk radar (AUT-106) looks at for customers. */
import { CrmActivity } from '../crm/models/crmActivity.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmContact } from '../crm/models/crmContact.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CrmLead } from '../crm/models/crmLead.model';
import type { RadarContext } from '../radar/radar.context';
import { clamp01, plural, registerRiskSignal, type RiskHit, type RiskRef } from '../radar/radar.registry';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { OPEN_TICKET, ticketSlaState } from './customer360.service';

const DAY = 86_400_000;

async function perCustomer<T extends { accountId?: unknown; customerOrgId?: unknown }>(ctx: RadarContext, rows: T[]): Promise<Array<{ ref: RiskRef; rows: T[] }>> {
  const out = new Map<string, { ref: RiskRef; rows: T[] }>();
  for (const row of rows) {
    const ref = await ctx.customerRef(row);
    if (!ref) continue;
    const key = `${ref.type}:${ref.id}`;
    if (!out.has(key)) out.set(key, { ref, rows: [] });
    out.get(key)!.rows.push(row);
  }
  return [...out.values()];
}

type InvoiceRow = { _id: unknown; number: string; accountId?: unknown; customerOrgId?: unknown; total?: number; amountPaid?: number; amountCredited?: number; currency?: string; dueDate: Date };

/** Sent invoices with money still owed after their due date, with the days since. */
export async function overdueInvoices(ctx: RadarContext) {
  const rows = await BillingInvoice.find({ taskflowOrganizationId: ctx.orgOid, status: { $in: ['sent', 'overdue'] }, dueDate: { $lt: ctx.today } })
    .select('number accountId customerOrgId total amountPaid amountCredited currency dueDate')
    .lean<InvoiceRow[]>();
  return rows
    .map((i) => ({ ...i, owed: (i.total ?? 0) - (i.amountPaid ?? 0) - (i.amountCredited ?? 0), days: Math.floor((ctx.today.getTime() - i.dueDate.getTime()) / DAY) }))
    .filter((i) => i.owed > 0.005 && i.days > 0);
}

registerRiskSignal({
  key: 'customer_breached_tickets',
  ring: 'customers',
  module: 'service',
  label: 'Tickets past their SLA',
  description: 'Open support tickets that missed their response or resolution time.',
  weight: 40,
  sees: 'ticket',
  async collect(ctx) {
    const open = await ServiceTicket.find({ taskflowOrganizationId: ctx.orgOid, status: { $in: OPEN_TICKET } }).select('accountId customerOrgId status firstResponseDueAt firstRespondedAt resolutionDueAt').lean();
    const breached = open.filter((t) => ticketSlaState(t, ctx.now.getTime()) === 'breached');
    return (await perCustomer(ctx, breached)).map(({ ref, rows }) => ({ ref, severity: clamp01(0.4 + rows.length * 0.2), reason: `${plural(rows.length, 'ticket')} past SLA` }));
  },
});

registerRiskSignal({
  key: 'customer_open_tickets',
  ring: 'customers',
  module: 'service',
  label: 'Many open tickets',
  description: 'An unusual number of support tickets open at once.',
  weight: 10,
  sees: 'ticket',
  params: [{ key: 'count', label: 'Open tickets', default: 5, min: 1, max: 500 }],
  async collect(ctx, param) {
    const open = await ServiceTicket.find({ taskflowOrganizationId: ctx.orgOid, status: { $in: OPEN_TICKET } }).select('accountId customerOrgId').lean();
    return (await perCustomer(ctx, open)).filter((c) => c.rows.length >= param('count')).map(({ ref, rows }) => ({ ref, severity: clamp01(0.5 * (rows.length / param('count'))), reason: `${rows.length} open tickets` }));
  },
});

registerRiskSignal({
  key: 'customer_low_csat',
  ring: 'customers',
  module: 'service',
  label: 'Unhappy ratings',
  description: 'The average support rating over the last 90 days is low, or clearly fell from the 90 days before.',
  weight: 30,
  sees: 'ticket',
  params: [{ key: 'score', label: 'Low below (1 to 5)', default: 3, min: 1, max: 5 }],
  async collect(ctx, param) {
    const since = (days: number) => new Date(ctx.now.getTime() - days * DAY);
    const rated = await ServiceTicket.find({ taskflowOrganizationId: ctx.orgOid, csatScore: { $gt: 0 }, updatedAt: { $gte: since(180) } }).select('accountId customerOrgId csatScore resolvedAt updatedAt').lean();
    const mean = (rows: typeof rated) => (rows.length ? rows.reduce((s, t) => s + t.csatScore!, 0) / rows.length : null);
    return (await perCustomer(ctx, rated)).flatMap(({ ref, rows }): RiskHit[] => {
      const at = (t: (typeof rows)[number]) => t.resolvedAt ?? t.updatedAt;
      const now = mean(rows.filter((t) => at(t) >= since(90)));
      const before = mean(rows.filter((t) => at(t) < since(90)));
      if (now === null) return [];
      const fell = before !== null && before - now >= 1;
      if (now >= param('score') && !fell) return [];
      return [{ ref, severity: now < param('score') ? clamp01(0.6 + (param('score') - now) / 4) : 0.5, reason: `CSAT ${now.toFixed(1)}${fell ? `, down from ${before!.toFixed(1)}` : ''}` }];
    });
  },
});

registerRiskSignal({
  key: 'customer_overdue_invoices',
  ring: 'customers',
  module: 'billing',
  label: 'Overdue invoices',
  description: 'Invoices this customer has not paid in time.',
  weight: 50,
  sees: 'invoice',
  params: [{ key: 'days', label: 'Overdue by at least (days)', default: 1, min: 1, max: 180 }],
  async collect(ctx, param) {
    const late = (await overdueInvoices(ctx)).filter((i) => i.days >= param('days'));
    return (await perCustomer(ctx, late)).map(({ ref, rows }) => {
      const worst = Math.max(...rows.map((i) => i.days));
      return { ref, severity: clamp01(0.5 + worst / 60 + (rows.length - 1) * 0.1), reason: rows.length === 1 ? `Invoice ${rows[0].number} ${plural(worst, 'day')} overdue` : `${rows.length} invoices overdue, the oldest by ${plural(worst, 'day')}` };
    });
  },
});

registerRiskSignal({
  key: 'customer_renewal',
  ring: 'customers',
  module: 'contracts',
  label: 'Renewal coming up',
  description: 'An active contract renews or ends soon, or its date has already passed.',
  weight: 25,
  sees: 'contract',
  params: [{ key: 'days', label: 'Within (days)', default: 60, min: 7, max: 365 }],
  async collect(ctx, param) {
    const rows = await CrmContract.find({ taskflowOrganizationId: ctx.orgOid, status: 'active', $or: [{ renewalDate: { $ne: null } }, { endDate: { $ne: null } }] }).select('title accountId customerOrgId renewalDate endDate autoRenew').lean();
    const due = rows.map((c) => ({ ...c, left: Math.round(((c.renewalDate ?? c.endDate)!.getTime() - ctx.today.getTime()) / DAY) })).filter((c) => c.left <= param('days') && !(c.autoRenew && c.left < 0));
    return (await perCustomer(ctx, due)).map(({ ref, rows: list }) => {
      const first = list.sort((a, b) => a.left - b.left)[0];
      const when = first.left < 0 ? `was due to renew ${plural(-first.left, 'day')} ago` : first.left === 0 ? 'renews today' : `${first.autoRenew ? 'renews itself' : 'is up for renewal'} in ${plural(first.left, 'day')}`;
      return { ref, severity: first.autoRenew ? 0.3 : clamp01(1 - (Math.max(0, first.left) / param('days')) * 0.6), reason: `${first.title} ${when}${list.length > 1 ? `, and ${list.length - 1} more` : ''}` };
    });
  },
});

registerRiskSignal({
  key: 'customer_no_contact',
  ring: 'customers',
  module: 'crm',
  label: 'No recent contact',
  description: 'No call, meeting, email or note with a current client (an account marked as client, or with an active contract) or on its deals.',
  weight: 20,
  sees: 'account',
  params: [{ key: 'days', label: 'For (days)', default: 30, min: 7, max: 365 }],
  async collect(ctx, param) {
    const own = { taskflowOrganizationId: ctx.orgOid };
    const contracted = new Set((await CrmContract.distinct('accountId', { ...own, status: 'active' })).map(String));
    const accounts = (await ctx.accounts()).filter((a) => a.type === 'client' || contracted.has(String(a._id)));
    const ids = accounts.map((a) => a._id);
    const [deals, contacts, leads] = await Promise.all([
      CrmDeal.find({ ...own, accountId: { $in: ids } }).select('accountId').lean(),
      CrmContact.find({ ...own, accountId: { $in: ids } }).select('accountId').lean(),
      CrmLead.find({ ...own, accountId: { $in: ids } }).select('accountId').lean(),
    ]);
    const accountOf = new Map<string, string>(accounts.map((a) => [String(a._id), String(a._id)]));
    for (const r of [...deals, ...contacts, ...leads]) accountOf.set(String(r._id), String(r.accountId));
    // A planned activity that is still open is not contact.
    const last = await CrmActivity.aggregate<{ _id: unknown; at: Date }>([
      { $match: { ...own, relatedType: { $in: ['account', 'deal', 'contact', 'lead'] }, $or: [{ completedAt: { $ne: null } }, { dueAt: null }] } },
      { $group: { _id: '$relatedId', at: { $max: { $ifNull: ['$completedAt', '$createdAt'] } } } },
    ]);
    const lastAt = new Map<string, Date>();
    for (const l of last) {
      const account = accountOf.get(String(l._id));
      if (account && l.at && (lastAt.get(account) ?? new Date(0)) < l.at) lastAt.set(account, l.at);
    }
    return accounts.flatMap((a): RiskHit[] => {
      const at = lastAt.get(String(a._id));
      const days = Math.floor((ctx.now.getTime() - (at ?? a.createdAt).getTime()) / DAY);
      return days >= param('days') ? [{ ref: { type: 'account', id: String(a._id) }, severity: clamp01(0.5 + (days - param('days')) / 120), reason: at ? `No contact for ${days} days` : `No contact recorded since it was added ${days} days ago` }] : [];
    });
  },
});
