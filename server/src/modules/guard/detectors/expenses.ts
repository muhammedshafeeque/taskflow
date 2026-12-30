import crypto from 'crypto';
import type { Readable } from 'stream';
import { locateStoredObject } from '../../../services/storage';
import { AccountExpense, type IAccountExpense } from '../../accounts/models/accountExpense.model';
import { getExpenseApprovalSettings } from '../../accounts/accounts.service';
import { ApprovalPolicy } from '../../approvals/approval.models';
import { VendorBill } from '../../ledger/ledger.models';
import { calendarDay } from '../../hrms/lossOfPay';
import { HrmsHoliday } from '../../hrms/models/hrmsPolicy.model';
import { loadShiftCalendar } from '../../hrms/shiftCalendar';
import { money, ymd, type GuardContext } from '../guard.context';
import { DAY, registerDetector, type GuardEvidence } from '../guard.registry';

type Claim = Pick<IAccountExpense, 'reference' | 'description' | 'amount' | 'currency' | 'expenseDate' | 'receiptUrls' | 'receiptHashes' | 'submittedBy' | 'vendorAccountId' | 'status' | 'createdAt'> & { _id: unknown };

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const show = (ctx: GuardContext, c: Claim): GuardEvidence => ({
  ref: `expense:${c._id}`,
  text: `${c.reference}: ${c.description}, ${money(c.amount, c.currency)}, spent ${ymd(c.expenseDate)}, claimed by ${ctx.name(c.submittedBy)} (${c.status})`,
  link: '/accounts/expenses',
  at: c.createdAt,
});

async function claims(ctx: GuardContext, extraDays = 0): Promise<Claim[]> {
  const rows = await AccountExpense.find({ taskflowOrganizationId: ctx.orgOid, status: { $nin: ['draft', 'rejected', 'void'] }, createdAt: { $gte: new Date(ctx.since.getTime() - extraDays * DAY), $lte: ctx.now } })
    .select('reference description amount currency expenseDate receiptUrls receiptHashes submittedBy vendorAccountId status createdAt')
    .sort({ createdAt: 1, _id: 1 })
    .lean<Claim[]>();
  await ctx.learn(rows.map((r) => r.submittedBy));
  return rows;
}

const keyOf = (url: string) => /\/api\/uploads\/([^/?#]+)/.exec(url)?.[1];

/** The content of each receipt, so the same photo uploaded twice is still the same receipt. Worked out once per claim. */
async function hashesOf(c: Claim): Promise<string[]> {
  if (c.receiptHashes) return c.receiptHashes;
  const out: string[] = [];
  for (const url of c.receiptUrls ?? []) {
    const key = keyOf(url);
    if (!key) continue;
    try {
      const located = await locateStoredObject(decodeURIComponent(key));
      const obj = located && (await located.driver.get(decodeURIComponent(key)));
      if (!obj) continue;
      const hash = crypto.createHash('sha256');
      for await (const chunk of obj.stream as Readable) hash.update(chunk as Buffer);
      out.push(hash.digest('hex'));
    } catch (err) {
      // Not remembered, so the next run tries again.
      console.error('[guard] a receipt could not be read', err);
      return out;
    }
  }
  await AccountExpense.updateOne({ _id: c._id }, { $set: { receiptHashes: out } }, { timestamps: false });
  return out;
}

registerDetector({
  key: 'expense_duplicate',
  area: 'expenses',
  module: 'accounts',
  label: 'Same expense claimed twice',
  description: 'The same receipt on two claims, or the same amount for the same vendor or description within a few days.',
  level: 'high',
  params: [{ key: 'days', label: 'Days between the two', default: 7, min: 0, max: 90 }],
  async collect(ctx, param) {
    const rows = await claims(ctx, param('days'));
    const receipts = new Map<Claim, Set<string>>();
    for (const c of rows) receipts.set(c, new Set([...(c.receiptUrls ?? []).map((u) => keyOf(u) ?? u), ...(await hashesOf(c))]));
    return rows.flatMap((c, i) => {
      if (c.createdAt < ctx.since) return [];
      const earlier = rows.slice(0, i);
      const receipt = earlier.filter((e) => [...receipts.get(c)!].some((r) => receipts.get(e)!.has(r)));
      const alike = earlier.filter(
        (e) =>
          !receipt.includes(e) &&
          e.amount === c.amount &&
          e.currency === c.currency &&
          Math.abs(+new Date(e.expenseDate) - +new Date(c.expenseDate)) <= param('days') * DAY &&
          ((e.vendorAccountId && String(e.vendorAccountId) === String(c.vendorAccountId)) || plain(e.description) === plain(c.description))
      );
      const same = [...receipt, ...alike];
      if (!same.length) return [];
      const others = same.map((e) => e.reference).join(', ');
      return [
        {
          key: String(c._id),
          summary: receipt.length ? `${c.reference} has the same receipt as ${others}` : `${c.reference} claims ${money(c.amount, c.currency)} again, like ${others}`,
          level: receipt.length ? ('high' as const) : ('medium' as const),
          people: [c, ...same].map((e) => e.submittedBy),
          evidence: [c, ...same].map((e) => show(ctx, e)),
        },
      ];
    });
  },
});

registerDetector({
  key: 'expense_under_limit',
  area: 'expenses',
  module: 'accounts',
  label: 'Claims just under an approval limit',
  description: 'One person claims amounts just below a limit, again and again. Uses the limits in the expense approval settings and the expense approval chain.',
  level: 'medium',
  params: [
    { key: 'percent', label: 'How close to the limit (%)', default: 10, min: 1, max: 50 },
    { key: 'count', label: 'Number of claims', default: 3, min: 2, max: 50 },
    { key: 'days', label: 'Within this many days', default: 30, min: 1, max: 365 },
  ],
  async collect(ctx, param) {
    const [settings, chain] = await Promise.all([getExpenseApprovalSettings(ctx.orgId), ApprovalPolicy.findOne({ taskflowOrganizationId: ctx.orgOid, recordType: 'expense', enabled: true }).lean()]);
    const limits = [...new Set([settings.singleApproverLimit, settings.maxClaimAmount, ...(chain?.steps ?? []).map((s) => s.aboveAmount)].filter((n): n is number => typeof n === 'number' && n > 0))];
    if (!limits.length) return [];
    const recent = (await claims(ctx)).filter((c) => c.submittedBy && +c.createdAt >= +ctx.now - param('days') * DAY);
    return [...new Set(recent.map((c) => String(c.submittedBy)))].flatMap((who) =>
      limits.flatMap((limit) => {
        const near = recent.filter((c) => String(c.submittedBy) === who && c.amount <= limit && c.amount >= limit * (1 - param('percent') / 100));
        if (near.length < param('count')) return [];
        return [{ key: `${who}:${limit}`, summary: `${ctx.name(who)} made ${near.length} claims just under the limit of ${money(limit)}`, people: [who], evidence: near.map((c) => show(ctx, c)) }];
      })
    );
  },
});

registerDetector({
  key: 'expense_day_off',
  area: 'expenses',
  module: 'accounts',
  label: 'Expenses on days off',
  description: 'One person claims expenses dated on weekends, shift days off or holidays several times.',
  level: 'low',
  params: [
    { key: 'count', label: 'Number of claims', default: 3, min: 1, max: 50 },
    { key: 'days', label: 'Within this many days', default: 30, min: 1, max: 365 },
  ],
  async collect(ctx, param) {
    const from = new Date(+ctx.now - param('days') * DAY);
    const recent = (await claims(ctx)).filter((c) => c.submittedBy && new Date(c.expenseDate) >= from);
    if (!recent.length) return [];
    const employeeOf = new Map([...(await ctx.employees()).values()].filter((e) => e.userId).map((e) => [e.userId!, e]));
    const ids = [...new Set(recent.map((c) => employeeOf.get(String(c.submittedBy))?.id).filter(Boolean))];
    const [calendar, holidays] = await Promise.all([loadShiftCalendar(ctx.orgOid, ids, from, ctx.now), HrmsHoliday.find({ taskflowOrganizationId: ctx.orgOid, optional: { $ne: true }, date: { $gte: new Date(+from - DAY) } }).lean()]);
    const reason = (c: Claim): string | null => {
      const e = employeeOf.get(String(c.submittedBy));
      const day = calendarDay(c.expenseDate);
      const holiday = holidays.find((h) => calendarDay(h.date) === day && (!h.location || h.location === (e?.location ?? '')));
      return holiday ? holiday.name : calendar.isOffDay(e?.id, day) ? 'day off' : null;
    };
    return [...new Set(recent.map((c) => String(c.submittedBy)))].flatMap((who) => {
      const off = recent.filter((c) => String(c.submittedBy) === who).map((c) => ({ c, why: reason(c) })).filter((x) => x.why);
      if (off.length < param('count')) return [];
      return [{ key: who, summary: `${ctx.name(who)} claimed ${off.length} expenses dated on days off`, people: [who], evidence: off.map(({ c, why }) => ({ ...show(ctx, c), text: `${show(ctx, c).text}: ${why}` })) }];
    });
  },
});

/**
 * The same vendor bill entered twice (AUT-117): the same file, the same vendor and invoice number, or the same vendor,
 * total and date. Paying it twice is the risk, so it is raised before payment.
 */
registerDetector({
  key: 'bill_duplicate',
  area: 'expenses',
  module: 'accounts',
  label: 'Same vendor bill entered twice',
  description: 'Two bills with the same file, the same vendor and invoice number, or the same vendor and total within a few days.',
  level: 'high',
  params: [{ key: 'days', label: 'Days between the two', default: 3, min: 0, max: 60 }],
  async collect(ctx, param) {
    const rows = await VendorBill.find({ taskflowOrganizationId: ctx.orgOid, status: { $ne: 'void' }, createdAt: { $gte: new Date(ctx.since.getTime() - 90 * DAY), $lte: ctx.now } })
      .select('number vendorBillRef vendorAccountId total currency billDate attachmentHashes createdBy createdAt')
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    await ctx.learn(rows.map((r) => r.createdBy));
    const show = (b: (typeof rows)[number]): GuardEvidence => ({
      ref: `bill:${b._id}`,
      text: `${b.number}${b.vendorBillRef ? ` (vendor ref ${b.vendorBillRef})` : ''}: ${money(b.total, b.currency)}, dated ${ymd(b.billDate)}, entered by ${ctx.name(b.createdBy)}`,
      link: `/accounts/bills?bill=${b._id}`,
      at: b.createdAt,
    });
    return rows.flatMap((b, i) => {
      if (b.createdAt < ctx.since) return [];
      const same = rows.slice(0, i).filter(
        (e) =>
          (b.attachmentHashes ?? []).some((h) => (e.attachmentHashes ?? []).includes(h)) ||
          (String(e.vendorAccountId) === String(b.vendorAccountId) &&
            ((b.vendorBillRef && e.vendorBillRef && plain(b.vendorBillRef) === plain(e.vendorBillRef)) ||
              (e.total === b.total && e.currency === b.currency && Math.abs(+new Date(e.billDate) - +new Date(b.billDate)) <= param('days') * DAY)))
      );
      if (!same.length) return [];
      return [{ key: String(b._id), summary: `${b.number} looks like ${same.map((e) => e.number).join(', ')} entered again`, people: [b, ...same].map((e) => e.createdBy), evidence: [b, ...same].map(show) }];
    });
  },
});
