/** What the risk radar (AUT-106) looks at for cash. */
import mongoose from 'mongoose';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { resolveProjectHourlyRate } from '../crm/commercialHandoff.service';
import { overdueInvoices } from '../customer360/riskSignals';
import { Issue } from '../issues/issue.model';
import { clamp01, plural, registerRiskSignal, type RiskHit } from '../radar/radar.registry';
import { WorkLog } from '../workLogs/workLog.model';
import { cashPosition } from './profitability';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const DAY = 86_400_000;

registerRiskSignal({
  key: 'cash_invoice_overdue',
  ring: 'cash',
  module: 'billing',
  label: 'Unpaid invoice',
  description: 'A sent invoice that is past its due date.',
  weight: 60,
  sees: 'invoice',
  params: [{ key: 'days', label: 'Overdue by at least (days)', default: 1, min: 1, max: 180 }],
  async collect(ctx, param) {
    const late = (await overdueInvoices(ctx)).filter((i) => i.days >= param('days'));
    return Promise.all(late.map(async (i): Promise<RiskHit> => ({ ref: { type: 'invoice', id: String(i._id) }, severity: clamp01(0.45 + i.days / 80), reason: `${await ctx.money(i.owed, i.currency)} unpaid, ${plural(i.days, 'day')} overdue` })));
  },
});

registerRiskSignal({
  key: 'cash_shortfall',
  ring: 'cash',
  module: 'accounts',
  label: 'Bank balance too low',
  description: 'The bank balance does not cover the next payroll, or the payroll and bills of the next 30 days. Needs a bank account in Accounts.',
  weight: 100,
  needs: [T.PLATFORM.PROFITABILITY.READ],
  async collect(ctx) {
    const cash = await cashPosition(String(ctx.orgOid));
    if (!cash.banks.length) return [];
    const { payrollEstimate: payroll, expectedOut } = cash.next30;
    const ref = { type: 'company' as const, id: String(ctx.orgOid) };
    if (payroll > 0 && cash.bankBalance < payroll) return [{ ref, severity: 1, reason: `${await ctx.money(cash.bankBalance)} in the bank, less than the next payroll of about ${await ctx.money(payroll)}` }];
    if (cash.bankBalance < expectedOut) return [{ ref, severity: 0.45, reason: `${await ctx.money(cash.bankBalance)} in the bank, less than the ${await ctx.money(expectedOut)} due out in 30 days` }];
    return [];
  },
});

registerRiskSignal({
  key: 'cash_receivables',
  ring: 'cash',
  module: 'billing',
  label: 'Receivables getting old',
  description: 'A large part of what customers owe is past its due date.',
  weight: 35,
  needs: [T.PLATFORM.PROFITABILITY.READ],
  params: [{ key: 'share', label: 'Overdue share of receivables (%)', default: 30, min: 5, max: 100 }],
  async collect(ctx, param) {
    const cash = await cashPosition(String(ctx.orgOid));
    const share = cash.receivables > 0 ? (cash.overdueReceivables / cash.receivables) * 100 : 0;
    if (share < param('share')) return [];
    return [{ ref: { type: 'company', id: String(ctx.orgOid) }, severity: clamp01(share / 100), reason: `${await ctx.money(cash.overdueReceivables)} of ${await ctx.money(cash.receivables)} owed by customers is overdue (${Math.round(share)}%)` }];
  },
});

registerRiskSignal({
  key: 'cash_unbilled_time',
  ring: 'cash',
  module: 'billing',
  label: 'Unbilled time',
  description: "Billable hours on a customer's project that nobody has invoiced for a while (up to 180 days back).",
  weight: 40,
  needs: [T.BILLING.TIME_TO_INVOICE.READ, T.BILLING.TIME_TO_INVOICE.MANAGE, T.PLATFORM.PROFITABILITY.READ],
  params: [
    { key: 'days', label: 'Older than (days)', default: 30, min: 7, max: 120 },
    { key: 'hours', label: 'At least this many hours', default: 10, min: 1, max: 1000 },
  ],
  async collect(ctx, param) {
    const projects = (await ctx.projects()).filter((p) => p.crmAccountId);
    const projectOf = new Map((await Issue.find({ project: { $in: projects.map((p) => p._id) } }).select('project').lean()).map((i) => [String(i._id), String(i.project)]));
    const logs = await WorkLog.aggregate<{ _id: unknown; minutes: number }>([
      { $match: { issue: { $in: [...projectOf.keys()].map((id) => new mongoose.Types.ObjectId(id)) }, billable: { $ne: false }, invoiceId: null, date: { $gte: new Date(ctx.now.getTime() - 180 * DAY), $lt: new Date(ctx.now.getTime() - param('days') * DAY) } } },
      { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } },
    ]);
    const hours = new Map<string, number>();
    for (const l of logs) {
      const id = projectOf.get(String(l._id))!;
      hours.set(id, (hours.get(id) ?? 0) + l.minutes / 60);
    }
    const hits: RiskHit[] = [];
    for (const [id, h] of hours) {
      if (h < param('hours')) continue;
      const { rate } = await resolveProjectHourlyRate(String(ctx.orgOid), id);
      hits.push({ ref: { type: 'project', id }, severity: clamp01(0.5 + h / 200), reason: `${Math.round(h)} billable hours older than ${param('days')} days not invoiced${rate ? `, about ${Math.round(h * rate).toLocaleString('en')} at ${rate} an hour` : ''}` });
    }
    return hits;
  },
});
