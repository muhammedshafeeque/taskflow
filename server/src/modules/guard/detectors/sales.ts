import { ApprovalRequest } from '../../approvals/approval.models';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { CommissionEntry } from '../../crm/commissions/commissions';
import { CrmDeal } from '../../crm/models/crmDeal.model';
import { CrmQuote } from '../../crm/models/crmQuote.model';
import { money, pct } from '../guard.context';
import { DAY, registerDetector } from '../guard.registry';

type Moved = { from: number; to: number };

registerDetector({
  key: 'quote_changed_after_approval',
  area: 'sales',
  module: 'crm',
  label: 'Quotation made cheaper after approval',
  description: 'A quotation is approved, then its total goes down or its discount goes up, without a new approval.',
  level: 'high',
  params: [{ key: 'percent', label: 'Cheaper by at least (%)', default: 1, min: 0, max: 100 }],
  async collect(ctx, param) {
    const approvals = await ApprovalRequest.find({ taskflowOrganizationId: ctx.orgOid, recordType: 'quote', status: 'approved', completedAt: { $gte: ctx.since, $lte: ctx.now } }).sort({ completedAt: 1 }).lean();
    const quotes = new Map((await CrmQuote.find({ _id: { $in: approvals.map((a) => a.recordId) }, taskflowOrganizationId: ctx.orgOid }).select('title currency total history').lean()).map((q) => [String(q._id), q]));
    const found = approvals.flatMap((a) => {
      const quote = quotes.get(String(a.recordId));
      // Up to the next approval: that one covers what changed before it.
      const next = approvals.find((b) => String(b.recordId) === String(a.recordId) && b.completedAt! > a.completedAt!);
      if (!quote || next) return [];
      const edits = quote.history.filter((h) => {
        if (h.action !== 'updated' || new Date(h.at) <= a.completedAt!) return false;
        const total = h.meta?.total as Moved | undefined;
        const discount = h.meta?.discountPercent as Moved | undefined;
        return (total && total.to < total.from) || (discount && discount.to > discount.from);
      });
      if (!edits.length) return [];
      const first = (edits.find((h) => h.meta?.total)?.meta?.total as Moved | undefined)?.from ?? a.amount;
      const drop = -pct(first, quote.total);
      return drop >= param('percent') && quote.total < first ? [{ a, quote, edits, drop }] : [];
    });
    await ctx.learn(found.flatMap((f) => [...f.edits.map((h) => h.userId), ...f.a.steps.map((s) => s.decidedBy)]));
    return found.map(({ a, quote, edits, drop }) => ({
      key: String(a._id),
      summary: `"${quote.title}" became ${drop}% cheaper after it was approved`,
      people: edits.map((h) => h.userId),
      evidence: [
        { ref: `approval:${a._id}`, text: `Approved at ${money(a.amount, a.currency ?? quote.currency)}${a.discountPercent ? ` with ${a.discountPercent}% discount` : ''}${a.steps.some((s) => s.decidedBy) ? ` by ${[...new Set(a.steps.filter((s) => s.decidedBy).map((s) => ctx.name(s.decidedBy)))].join(', ')}` : ''}`, at: a.completedAt },
        ...edits.map((h) => ({ ref: `edit:${+new Date(h.at)}`, text: `${ctx.name(h.userId)}: ${h.message}`, link: `/crm/quotes/${quote._id}`, at: h.at })),
      ],
    }));
  },
});

registerDetector({
  key: 'invoice_reissued_lower',
  area: 'sales',
  module: 'billing',
  label: 'Invoice voided and reissued for less',
  description: 'An invoice that had gone out is voided, and the same customer gets a new one for less around the same time.',
  level: 'high',
  params: [
    { key: 'days', label: 'Days between the two', default: 14, min: 1, max: 180 },
    { key: 'percent', label: 'Lower by at least (%)', default: 1, min: 0, max: 100 },
  ],
  async collect(ctx, param) {
    const audits = await ctx.audits(['billing.invoice.void']);
    const voided = await BillingInvoice.find({ taskflowOrganizationId: ctx.orgOid, _id: { $in: audits.map((a) => a.resourceId) }, status: 'void' }).lean();
    if (!voided.length) return [];
    const others = await BillingInvoice.find({ taskflowOrganizationId: ctx.orgOid, accountId: { $in: voided.map((v) => v.accountId) }, status: { $ne: 'void' }, createdAt: { $gte: ctx.since } }).sort({ createdAt: 1 }).lean();
    await ctx.learn([...audits.map((a) => a.user), ...others.map((o) => o.createdBy)]);
    const differ = (a: unknown, b: unknown) => Boolean(a && b && String(a) !== String(b));
    return voided.flatMap((v) => {
      const audit = audits.filter((a) => a.resourceId === String(v._id)).pop()!;
      // A draft was never sent to anyone.
      if (audit.meta?.from === 'draft') return [];
      // The replacement is the one closest in amount: reissued in full is fine, whatever else the customer was invoiced.
      const [again] = others
        .filter(
          (o) =>
            String(o.accountId) === String(v.accountId) &&
            o.currency === v.currency &&
            o.createdAt > v.createdAt &&
            Math.abs(+o.createdAt - +audit.createdAt) <= param('days') * DAY &&
            !differ(o.projectId, v.projectId) &&
            !differ(o.contractId, v.contractId) &&
            !differ(o.servicePeriodStart && +o.servicePeriodStart, v.servicePeriodStart && +v.servicePeriodStart)
        )
        .sort((a, b) => Math.abs(a.total - v.total) - Math.abs(b.total - v.total));
      if (!again || again.total >= v.total || -pct(v.total, again.total) < param('percent')) return [];
      return [
        {
          key: String(v._id),
          summary: `Invoice ${v.number} was voided and ${again.number} issued for ${money(v.total - again.total, v.currency)} less`,
          people: [audit.user, again.createdBy],
          evidence: [
            { ref: `void:${v._id}`, text: `${v.number}, ${money(v.total, v.currency)}, voided by ${ctx.name(audit.user)} (was ${audit.meta?.from ?? 'sent'})`, link: `/billing/invoices/${v._id}`, at: audit.createdAt },
            { ref: `invoice:${again._id}`, text: `${again.number}, ${money(again.total, again.currency)}, created by ${ctx.name(again.createdBy)}`, link: `/billing/invoices/${again._id}`, at: again.createdAt },
          ],
          audit: [audit._id],
        },
      ];
    });
  },
});

registerDetector({
  key: 'invoice_lowered_after_sending',
  area: 'sales',
  module: 'billing',
  label: 'Invoice lowered after it was sent',
  description: 'The total of an invoice that is no longer a draft goes down.',
  level: 'high',
  params: [{ key: 'percent', label: 'Lower by at least (%)', default: 1, min: 0, max: 100 }],
  async collect(ctx, param) {
    const rows = (await ctx.audits(['billing.invoice.amount'])).filter((a) => a.meta && a.meta.to < a.meta.from && -pct(a.meta.from, a.meta.to) >= param('percent'));
    const invoices = new Map((await BillingInvoice.find({ taskflowOrganizationId: ctx.orgOid, _id: { $in: rows.map((a) => a.resourceId) } }).select('number currency').lean()).map((i) => [String(i._id), i]));
    await ctx.learn(rows.map((a) => a.user));
    return rows.flatMap((a) => {
      const i = invoices.get(String(a.resourceId));
      if (!i) return [];
      const text = `${money(a.meta!.from, i.currency)} to ${money(a.meta!.to, i.currency)} by ${ctx.name(a.user)} while it was ${a.meta!.status}`;
      return [{ key: String(a._id), summary: `Invoice ${i.number} was lowered after it was sent`, people: [a.user], evidence: [{ ref: `audit:${a._id}`, text, link: `/billing/invoices/${i._id}`, at: a.createdAt }], audit: [a._id] }];
    });
  },
});

registerDetector({
  key: 'commission_reopened_deal',
  area: 'sales',
  module: 'crm',
  label: 'Commission on a reopened deal',
  description: 'Commission stays approved or paid although the deal was reopened or lost after it was won.',
  level: 'high',
  params: [],
  async collect(ctx) {
    const entries = await CommissionEntry.find({ taskflowOrganizationId: ctx.orgOid, status: { $in: ['approved', 'paid'] } }).lean();
    const deals = new Map((await CrmDeal.find({ _id: { $in: entries.map((e) => e.dealId) }, taskflowOrganizationId: ctx.orgOid }).select('title status wonAt value currency ownerId updatedAt').lean()).map((d) => [String(d._id), d]));
    const found = entries.flatMap((e) => {
      const deal = deals.get(String(e.dealId));
      const decided = e.decidedAt ?? e.paidAt;
      if (!deal || deal.updatedAt < ctx.since) return [];
      const state = deal.status !== 'won' ? `is now ${deal.status}` : decided && deal.wonAt && deal.wonAt > decided ? 'was reopened and won again' : null;
      return state ? [{ e, deal, state }] : [];
    });
    const audits = found.length ? await ctx.audits(['crm.commission.approved', 'crm.commission.paid', 'crm.commission.amount'], { resourceId: { $in: found.map((f) => String(f.e._id)) } }) : [];
    await ctx.learn(found.flatMap((f) => [f.e.userId, f.e.decidedBy]));
    return found.map(({ e, deal, state }) => ({
      key: String(e._id),
      summary: `Commission of ${ctx.name(e.userId)} is ${e.status}, but "${deal.title}" ${state}`,
      people: [e.userId, deal.ownerId, e.decidedBy],
      evidence: [
        { ref: `commission:${e._id}`, text: `${money(e.amount, e.currency)} on a deal of ${money(e.base, e.currency)}, ${e.status}${e.decidedBy ? ` by ${ctx.name(e.decidedBy)}` : ''}`, link: '/crm/commissions', at: e.decidedAt ?? e.paidAt ?? null },
        { ref: `deal:${deal._id}:${deal.status}:${deal.wonAt ? +deal.wonAt : ''}`, text: `"${deal.title}" ${state}, value ${money(deal.value ?? 0, deal.currency)}`, link: `/crm/deals/${deal._id}`, at: deal.status === 'won' ? deal.wonAt : deal.updatedAt },
      ],
      audit: audits.filter((a) => a.resourceId === String(e._id)).map((a) => a._id),
    }));
  },
});
