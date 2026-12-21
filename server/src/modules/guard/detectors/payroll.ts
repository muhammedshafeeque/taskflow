import { calendarDay } from '../../hrms/lossOfPay';
import { HrmsPayChange } from '../../hrms/models/hrmsPayChange.model';
import { HrmsPayrollRun } from '../../hrms/models/hrmsPayroll.model';
import { money, pct, ymd, type GuardContext } from '../guard.context';
import { DAY, registerDetector, type GuardEvidence } from '../guard.registry';

type Slip = { employeeId: unknown; name?: string; currency?: string; net?: number; daysNotEmployed?: number; commissions?: Array<{ amount?: number; paid?: boolean }>; overtime?: Array<{ amount?: number }>; adjustments?: Array<{ name?: string; amount?: number; kind?: string }> };
type Run = { _id: unknown; period: string; status: string; payslips: Slip[]; preparedAt?: Date | null; finalizedAt?: Date | null; preparedBy?: unknown; finalizedBy?: unknown; createdAt: Date };

/** Payroll runs, oldest first, with the two months before the period looked at, to compare with. */
async function runs(ctx: GuardContext): Promise<Run[]> {
  const first = ymd(new Date(+ctx.since - 62 * DAY)).slice(0, 7);
  const rows = await HrmsPayrollRun.find({ taskflowOrganizationId: ctx.orgOid, period: { $gte: first } }).sort({ period: 1 }).lean();
  return rows as unknown as Run[];
}
const runEvidence = (r: Run): GuardEvidence => ({ ref: `run:${r._id}`, text: `Payroll ${r.period} (${r.status})`, link: '/hrms/payroll', at: r.finalizedAt ?? r.preparedAt ?? r.createdAt });
const inRun = (r: Run, employeeId: string) => r.payslips.find((p) => String(p.employeeId) === employeeId);
const recent = (ctx: GuardContext, r: Run) => +(r.finalizedAt ?? r.preparedAt ?? r.createdAt) >= +ctx.since;

/** The run a change came just before: made up to `days` before it was prepared, or while it was still a draft. */
function runAfter(all: Run[], employeeId: string, at: Date, days: number): Run | undefined {
  return all.find((r) => {
    const prepared = r.preparedAt ?? r.createdAt;
    return inRun(r, employeeId) && +prepared - +at <= days * DAY && (r.status === 'draft' || at <= (r.finalizedAt ?? prepared));
  });
}
const closeness = [{ key: 'days', label: 'Days before the payroll run', default: 5, min: 1, max: 31 }];

registerDetector({
  key: 'payroll_pay_change',
  area: 'payroll',
  module: 'hrms',
  label: 'Pay raised just before payroll',
  description: 'A salary goes up shortly before a payroll run is prepared, or while it is a draft. Starting pay is not counted.',
  level: 'medium',
  params: [...closeness, { key: 'percent', label: 'Raise of at least (%)', default: 10, min: 1, max: 500 }],
  async collect(ctx, param) {
    const [changes, all, employees] = await Promise.all([
      HrmsPayChange.find({ taskflowOrganizationId: ctx.orgOid, createdAt: { $gte: ctx.since, $lte: ctx.now }, source: { $in: ['edit', 'job_change'] }, 'annualCtc.from': { $gt: 0 } }).lean(),
      runs(ctx),
      ctx.employees(),
    ]);
    const audits = await ctx.audits(['hr.pay.change']);
    await ctx.learn(changes.map((c) => c.by));
    return changes.flatMap((c) => {
      const id = String(c.employeeId);
      const { from, to } = c.annualCtc!;
      const employee = employees.get(id);
      const run = runAfter(all, id, c.createdAt, param('days'));
      const raise = pct(from!, to ?? 0);
      if (!employee || !run || raise < param('percent')) return [];
      return [
        {
          key: String(c._id),
          employeeId: id,
          summary: `${employee.name}'s pay went up ${raise}% just before the ${run.period} payroll`,
          people: [employee.userId, c.by],
          evidence: [
            { ref: `pay:${c._id}`, text: `Yearly pay from ${money(from!, c.currencyAfter)} to ${money(to ?? 0, c.currencyAfter)} by ${ctx.name(c.by)}, from ${ymd(c.effectiveDate)}. Reason: ${c.reason || 'none given'}`, link: '/hrms/employees', at: c.createdAt },
            runEvidence(run),
          ],
          audit: audits.filter((a) => a.meta?.payChangeId === String(c._id)).map((a) => a._id),
        },
      ];
    });
  },
});

registerDetector({
  key: 'payroll_bank_change',
  area: 'payroll',
  module: 'hrms',
  label: 'Bank details changed just before payroll',
  description: 'Someone’s bank account is changed, or removed and added again, shortly before a payroll run or while it is a draft.',
  level: 'high',
  params: closeness,
  async collect(ctx, param) {
    const [audits, all, employees] = await Promise.all([ctx.audits(['hr.bank.add', 'hr.bank.update', 'hr.bank.remove']), runs(ctx), ctx.employees()]);
    await ctx.learn(audits.map((a) => a.user));
    return audits.flatMap((a, i) => {
      const id = String(a.resourceId);
      const employee = employees.get(id);
      const removed = a.action === 'hr.bank.add' ? audits.slice(0, i).reverse().find((b) => b.action === 'hr.bank.remove' && String(b.resourceId) === id) : undefined;
      // First bank details of a new person are expected.
      if (!employee || a.action === 'hr.bank.remove' || (a.action === 'hr.bank.add' && !removed)) return [];
      const run = runAfter(all, id, a.createdAt, param('days'));
      if (!run) return [];
      const from = a.meta?.from ?? removed?.meta?.account ?? 'none';
      const what = a.action === 'hr.bank.add' ? 'removed and added again' : `${((a.meta?.changed as string[]) ?? []).join(', ') || 'details'} changed`;
      return [
        {
          key: String(a._id),
          employeeId: id,
          summary: `${employee.name}'s bank details changed just before the ${run.period} payroll`,
          people: [employee.userId, a.user, removed?.user],
          evidence: [{ ref: `bank:${a._id}`, text: `Account ${from} to ${a.meta?.to ?? 'unknown'}: ${what} by ${ctx.name(a.user)}`, link: '/hrms/employees', at: a.createdAt }, runEvidence(run)],
          audit: [...(removed ? [removed._id] : []), a._id],
        },
      ];
    });
  },
});

registerDetector({
  key: 'payroll_after_exit',
  area: 'payroll',
  module: 'hrms',
  label: 'Paid after leaving',
  description: 'A payroll run pays someone for a month that starts after their exit date.',
  level: 'high',
  params: [{ key: 'months', label: 'Months allowed for a final settlement', default: 0, min: 0, max: 12 }],
  async collect(ctx, param) {
    const [all, employees] = await Promise.all([runs(ctx), ctx.employees()]);
    return all
      .filter((r) => recent(ctx, r))
      .flatMap((r) =>
        r.payslips.flatMap((p) => {
          const e = employees.get(String(p.employeeId));
          if (!e?.exitDate || !((p.net ?? 0) > 0)) return [];
          const exit = calendarDay(e.exitDate);
          const months = Number(r.period.slice(0, 4)) * 12 + Number(r.period.slice(5, 7)) - (Number(exit.slice(0, 4)) * 12 + Number(exit.slice(5, 7)));
          if (months <= param('months')) return [];
          return [
            {
              key: `${r._id}:${e.id}`,
              employeeId: e.id,
              summary: `${e.name} left on ${exit} and is paid in the ${r.period} payroll`,
              people: [e.userId, r.preparedBy, r.finalizedBy],
              evidence: [{ ref: `exit:${e.id}`, text: `Exit date ${exit}`, link: '/hrms/employees', at: e.exitDate }, { ...runEvidence(r), text: `Payroll ${r.period} (${r.status}): net pay ${money(p.net ?? 0, p.currency)}` }],
            },
          ];
        })
      );
  },
});

registerDetector({
  key: 'payroll_net_jump',
  area: 'payroll',
  module: 'hrms',
  label: 'Big jump in net pay',
  description: 'Someone’s net pay is much higher than in the payroll before. A first, partial month is not compared.',
  level: 'medium',
  params: [{ key: 'percent', label: 'Higher by at least (%)', default: 30, min: 5, max: 1000 }],
  async collect(ctx, param) {
    const [all, employees] = await Promise.all([runs(ctx), ctx.employees()]);
    return all.flatMap((r, i) => {
      const before = all[i - 1];
      if (!before || !recent(ctx, r)) return [];
      return r.payslips.flatMap((p) => {
        const id = String(p.employeeId);
        const e = employees.get(id);
        const last = inRun(before, id);
        const up = last ? pct(last.net ?? 0, p.net ?? 0) : 0;
        if (!e || !last || !((last.net ?? 0) > 0) || (last.daysNotEmployed ?? 0) > 0 || last.currency !== p.currency || up < param('percent')) return [];
        const sum = (list?: Array<{ amount?: number }>) => (list ?? []).reduce((n, x) => n + (x.amount ?? 0), 0);
        const extras = [
          ['commission', sum(p.commissions?.filter((c) => c.paid !== false))],
          ['overtime', sum(p.overtime)],
          ...(p.adjustments ?? []).filter((a) => a.kind === 'earning').map((a) => [a.name ?? 'adjustment', a.amount ?? 0] as const),
        ].filter(([, n]) => Number(n) > 0);
        return [
          {
            key: `${r._id}:${id}`,
            employeeId: id,
            summary: `${e.name}'s net pay is up ${up}% in the ${r.period} payroll`,
            people: [e.userId, r.preparedBy, r.finalizedBy],
            evidence: [
              { ...runEvidence(before), text: `Payroll ${before.period}: net pay ${money(last.net ?? 0, p.currency)}` },
              { ...runEvidence(r), text: `Payroll ${r.period} (${r.status}): net pay ${money(p.net ?? 0, p.currency)}${extras.length ? `, including ${extras.map(([name, n]) => `${name} ${money(Number(n))}`).join(', ')}` : ''}` },
            ],
          },
        ];
      });
    });
  },
});
