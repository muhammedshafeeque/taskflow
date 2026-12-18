/**
 * What the risk radar (AUT-106) looks at for people. Only HR and the person's managers ever see these, never the
 * person; anything that tells about pay needs the right to see pay, for managers too.
 */
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { clamp01, plural, registerRiskSignal, type RiskHit } from '../radar/radar.registry';
import { getEngagement } from '../resources/engagement.service';
import { HrmsJobChange } from './models/hrmsJobChange.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsOvertime } from './models/hrmsOvertime.model';
import { HrmsPayChange } from './models/hrmsPayChange.model';
import { HrmsReview } from './models/hrmsPeople.model';
import { getHrSettings } from './policy.service';
import { daysLeft, probationState } from './probation';

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const DAY = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const monthsAgo = (from: Date, n: number) => new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() - n, Math.min(from.getUTCDate(), 28)));
const hit = (id: unknown, severity: number, reason: string): RiskHit => ({ ref: { type: 'employee', id: String(id) }, severity: clamp01(severity), reason });

registerRiskSignal({
  key: 'person_overloaded',
  ring: 'people',
  module: 'resources',
  label: 'Over-allocated',
  description: "Busier than the workspace's over-allocation limit for weeks, from allocations, planned and logged work. Looks at the last 4 weeks and the next 4.",
  weight: 55,
  managers: true,
  params: [{ key: 'weeks', label: 'In at least this many of the 8 weeks', default: 2, min: 1, max: 8 }],
  async collect(ctx, param) {
    const byUser = new Map((await ctx.employees()).filter((e) => e.userId).map((e) => [String(e.userId), e]));
    if (!byUser.size) return [];
    const from = new Date(ctx.today.getTime() - 28 * DAY);
    const report = await getEngagement(String(ctx.orgOid), { from: ymd(from), to: ymd(new Date(from.getTime() + 55 * DAY)) });
    return report.people.flatMap((p) => {
      const employee = byUser.get(p.userId);
      if (!employee) return [];
      const weeks: number[] = [];
      for (let i = 0; i < p.days.length; i += 7) {
        const days = p.days.slice(i, i + 7).filter((d) => d.level !== 'off');
        if (days.length) weeks.push(days.reduce((s, d) => s + d.engagementPct, 0) / days.length);
      }
      const over = weeks.filter((w) => w > report.overPct);
      if (over.length < param('weeks')) return [];
      const average = Math.round(over.reduce((s, w) => s + w, 0) / over.length);
      return [hit(employee._id, 0.5 + over.length * 0.06 + (average - report.overPct) / 200, `${average}% busy in ${over.length} of 8 weeks (the last 4 and the next 4)`)];
    });
  },
});

registerRiskSignal({
  key: 'person_no_leave',
  ring: 'people',
  module: 'hrms',
  label: 'No leave taken',
  description: 'No approved leave for a long time.',
  weight: 15,
  managers: true,
  needs: [H.LEAVE.READ, H.LEAVE.MANAGE],
  params: [{ key: 'months', label: 'For (months)', default: 6, min: 1, max: 24 }],
  async collect(ctx, param) {
    const since = monthsAgo(ctx.today, param('months'));
    const people = (await ctx.employees()).filter((e) => e.joinedDate < since);
    const rested = new Set((await HrmsLeaveRequest.distinct('employeeId', { employeeId: { $in: people.map((e) => e._id) }, status: 'approved', startDate: { $lte: ctx.today }, endDate: { $gte: since } })).map(String));
    return people.filter((e) => !rested.has(String(e._id))).map((e) => hit(e._id, 1, `No leave taken in ${plural(param('months'), 'month')}`));
  },
});

registerRiskSignal({
  key: 'person_overtime',
  ring: 'people',
  module: 'hrms',
  label: 'A lot of overtime',
  description: 'Overtime claimed over the last 30 days.',
  weight: 25,
  managers: true,
  needs: [H.ATTENDANCE.READ, H.ATTENDANCE.MANAGE],
  params: [{ key: 'hours', label: 'Hours in 30 days', default: 20, min: 1, max: 200 }],
  async collect(ctx, param) {
    const rows = await HrmsOvertime.find({ taskflowOrganizationId: ctx.orgOid, status: { $in: ['pending', 'approved', 'paid'] }, workDate: { $gte: new Date(ctx.today.getTime() - 30 * DAY) } }).select('employeeId minutes').lean();
    const hours = new Map<string, number>();
    for (const r of rows) hours.set(String(r.employeeId), (hours.get(String(r.employeeId)) ?? 0) + r.minutes / 60);
    const here = new Set((await ctx.employees()).map((e) => String(e._id)));
    return [...hours].filter(([id, h]) => here.has(id) && h >= param('hours')).map(([id, h]) => hit(id, 0.5 + (h / param('hours') - 1) / 2, `${Math.round(h)} hours of overtime in 30 days`));
  },
});

registerRiskSignal({
  key: 'person_no_review',
  ring: 'people',
  module: 'hrms',
  label: 'No recent review',
  description: 'No finished appraisal for a long time. Only checked when the company uses appraisals.',
  weight: 12,
  managers: true,
  needs: [H.APPRAISAL.READ, H.APPRAISAL.MANAGE],
  params: [{ key: 'months', label: 'For (months)', default: 12, min: 1, max: 36 }],
  async collect(ctx, param) {
    const finished = { taskflowOrganizationId: ctx.orgOid, status: 'completed' };
    if (!(await HrmsReview.exists(finished))) return [];
    const since = monthsAgo(ctx.today, param('months'));
    const reviewed = new Set((await HrmsReview.distinct('employeeId', { ...finished, completedAt: { $gte: since } })).map(String));
    return (await ctx.employees()).filter((e) => e.joinedDate < since && !reviewed.has(String(e._id))).map((e) => hit(e._id, 1, `No review in ${plural(param('months'), 'month')}`));
  },
});

registerRiskSignal({
  key: 'person_no_pay_change',
  ring: 'people',
  module: 'hrms',
  label: 'No pay change',
  description: 'Pay has not changed for a long time. Shown only to people who may see pay.',
  weight: 15,
  needs: [H.SALARY.READ, H.SALARY.MANAGE, H.PAYROLL.READ, H.PAYROLL.MANAGE],
  params: [{ key: 'months', label: 'For (months)', default: 18, min: 3, max: 60 }],
  async collect(ctx, param) {
    const since = monthsAgo(ctx.today, param('months'));
    const changed = new Set((await HrmsPayChange.distinct('employeeId', { taskflowOrganizationId: ctx.orgOid, effectiveDate: { $gte: since }, $or: [{ annualCtc: { $exists: true } }, { hourlyCostRate: { $exists: true } }] })).map(String));
    return (await ctx.employees())
      .filter((e) => (e.annualCtc ?? 0) > 0 && e.joinedDate < since && !changed.has(String(e._id)))
      .map((e) => hit(e._id, 1, `No pay change in ${plural(param('months'), 'month')}`));
  },
});

registerRiskSignal({
  key: 'person_manager_change',
  ring: 'people',
  module: 'hrms',
  label: 'New manager',
  description: 'Their reporting manager changed recently.',
  weight: 10,
  managers: true,
  params: [{ key: 'days', label: 'Within (days)', default: 90, min: 7, max: 365 }],
  async collect(ctx, param) {
    const rows = await HrmsJobChange.find({ taskflowOrganizationId: ctx.orgOid, status: 'applied', 'to.managerId': { $ne: null }, effectiveDate: { $gte: new Date(ctx.today.getTime() - param('days') * DAY) } }).select('employeeId effectiveDate').sort({ effectiveDate: -1 }).lean();
    const here = new Set((await ctx.employees()).map((e) => String(e._id)));
    const latest = new Map<string, Date>();
    for (const r of rows) if (here.has(String(r.employeeId)) && !latest.has(String(r.employeeId))) latest.set(String(r.employeeId), r.effectiveDate);
    return [...latest].map(([id, at]) => hit(id, 1, `New manager since ${ymd(at)}`));
  },
});

registerRiskSignal({
  key: 'person_probation',
  ring: 'people',
  module: 'hrms',
  label: 'Probation ending',
  description: 'Probation ends soon, or has ended without a decision. Starts with the reminder days in HR settings.',
  weight: 40,
  managers: true,
  async collect(ctx) {
    const { probationReminderDays } = await getHrSettings(String(ctx.orgOid));
    return (await ctx.employees()).flatMap((e) => {
      const state = e.status === 'probation' ? probationState(e.probationEndDate, ctx.today, probationReminderDays ?? 14) : 'no_date';
      if (state !== 'due_soon' && state !== 'overdue') return [];
      const left = daysLeft(e.probationEndDate!, ctx.today);
      return [hit(e._id, left < 0 ? 1 : 0.65, left < 0 ? `Probation ended ${plural(-left, 'day')} ago without a decision` : left === 0 ? 'Probation ends today' : `Probation ends in ${plural(left, 'day')}`)];
    });
  },
});
