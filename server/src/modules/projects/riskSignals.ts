/** What the risk radar (AUT-106) looks at in projects. */
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { CrmContract } from '../crm/models/crmContract.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { profitability } from '../insights/profitability';
import { Milestone } from '../milestones/milestone.model';
import { clamp01, plural, registerRiskSignal, type RiskHit } from '../radar/radar.registry';
import { ChangeRequest } from '../requirements/requirement.models';
import { Sprint } from '../sprints/sprint.model';
import { WorkLog } from '../workLogs/workLog.model';
import { ProjectStatusReport } from './statusReports.service';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const DAY = 86_400_000;
const pct = (n: number) => `${Math.round(n)}%`;

function group<T, K>(rows: T[], key: (r: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return out;
}

registerRiskSignal({
  key: 'project_behind_plan',
  ring: 'projects',
  module: 'pm',
  label: 'Behind plan',
  description: 'A milestone is late, or a milestone or running sprint has much less done than the time that has gone by.',
  weight: 55,
  params: [{ key: 'gap', label: 'Behind by at least (percentage points)', default: 25, min: 5, max: 90 }],
  async collect(ctx, param) {
    const projects = await ctx.projects();
    const ids = projects.map((p) => p._id);
    const [issues, milestones, sprints] = await Promise.all([
      ctx.issues(),
      Milestone.find({ project: { $in: ids }, dueDate: { $ne: null } }).select('project name status dueDate baselineStartDate createdAt').lean(),
      Sprint.find({ project: { $in: ids }, status: 'active', startDate: { $ne: null }, endDate: { $ne: null } }).select('project name startDate endDate').lean(),
    ]);
    const found: Array<{ project: string; severity: number; reason: string }> = [];
    const burn = (project: string, name: string, work: typeof issues, start: Date, end: Date) => {
      if (work.length < 3 || end <= start) return;
      const elapsed = clamp01((ctx.now.getTime() - start.getTime()) / (end.getTime() - start.getTime())) * 100;
      const done = (work.filter((i) => i.closed).length / work.length) * 100;
      if (elapsed - done >= param('gap')) found.push({ project, severity: clamp01(0.3 + (elapsed - done) / 120), reason: `${name} is ${pct(done)} done with ${pct(elapsed)} of its time gone` });
    };
    const byMilestone = group(issues.filter((i) => i.milestone), (i) => String(i.milestone));
    const bySprint = group(issues.filter((i) => i.sprint), (i) => String(i.sprint));
    for (const m of milestones) {
      if (/complete|done|closed/i.test(String(m.status ?? ''))) continue;
      const late = Math.floor((ctx.today.getTime() - new Date(m.dueDate!).getTime()) / DAY);
      if (late > 0) found.push({ project: String(m.project), severity: clamp01(0.6 + late / 60), reason: `${m.name} is ${plural(late, 'day')} late` });
      else burn(String(m.project), m.name, byMilestone.get(String(m._id)) ?? [], m.baselineStartDate ?? m.createdAt, m.dueDate!);
    }
    for (const s of sprints) burn(String(s.project), s.name, bySprint.get(String(s._id)) ?? [], s.startDate!, s.endDate!);
    return [...group(found, (f) => f.project)].map(([id, list]): RiskHit => {
      list.sort((a, b) => b.severity - a.severity);
      return { ref: { type: 'project', id }, severity: clamp01(list[0].severity + (list.length - 1) * 0.1), reason: list.slice(0, 2).map((f) => f.reason).join('; ') + (list.length > 2 ? `; and ${list.length - 2} more` : '') };
    });
  },
});

registerRiskSignal({
  key: 'project_overdue_work',
  ring: 'projects',
  module: 'pm',
  label: 'Overdue work',
  description: 'A large part of the open work with a due date is past it.',
  weight: 25,
  params: [{ key: 'share', label: 'Overdue share of dated open work (%)', default: 25, min: 1, max: 100 }],
  async collect(ctx, param) {
    const dated = group((await ctx.issues()).filter((i) => !i.closed && i.dueDate), (i) => i.projectId);
    return [...dated].flatMap(([id, list]) => {
      const late = list.filter((i) => i.dueDate! < ctx.today).length;
      const share = (late / list.length) * 100;
      return late && share >= param('share') ? [{ ref: { type: 'project' as const, id }, severity: clamp01(0.4 + share / 150), reason: `${plural(late, 'issue')} overdue, ${pct(share)} of the open work with a date` }] : [];
    });
  },
});

registerRiskSignal({
  key: 'project_over_budget',
  ring: 'projects',
  module: 'pm',
  label: 'Over budget',
  description: 'The cost of the logged time, expenses and bills against what was sold: the contracts, else the accepted quotations, else the won deals of the project, plus approved change requests.',
  weight: 60,
  params: [{ key: 'warn', label: 'Warn from (% of the budget used)', default: 90, min: 50, max: 100 }],
  needs: [T.PLATFORM.PROFITABILITY.READ],
  async collect(ctx, param) {
    const projects = await ctx.projects();
    const mine = { taskflowOrganizationId: ctx.orgOid, projectId: { $in: projects.map((p) => p._id) } };
    const [contracts, quotes, deals, changes, costs] = await Promise.all([
      CrmContract.find({ ...mine, status: { $in: ['active', 'expired'] }, value: { $gt: 0 } }).select('projectId value currency').lean(),
      CrmQuote.find({ ...mine, status: 'accepted' }).select('projectId subtotal discountAmount total taxTotal currency').lean(),
      CrmDeal.find({ ...mine, status: 'won', value: { $gt: 0 } }).select('projectId value currency').lean(),
      ChangeRequest.find({ project: mine.projectId, status: 'approved', costImpact: { $ne: 0 } }).select('project costImpact currency').lean(),
      profitability(String(ctx.orgOid), new Date(0), ctx.now),
    ]);
    const sums = async (rows: Array<{ id: unknown; amount: number; currency?: string | null }>) => {
      const out = new Map<string, number | null>();
      for (const r of rows) {
        const value = await ctx.inBase(r.amount, r.currency);
        const before = out.get(String(r.id));
        // One amount without an exchange rate makes the budget unknown, not smaller.
        out.set(String(r.id), value === null || before === null ? null : (before ?? 0) + value);
      }
      return out;
    };
    const sources = [
      { name: 'contract', by: await sums(contracts.map((c) => ({ id: c.projectId, amount: c.value, currency: c.currency }))) },
      { name: 'quotation', by: await sums(quotes.map((q) => ({ id: q.projectId, amount: (q.total ?? 0) - (q.taxTotal ?? 0), currency: q.currency }))) },
      { name: 'deal', by: await sums(deals.map((d) => ({ id: d.projectId, amount: d.value, currency: d.currency }))) },
    ];
    const extra = await sums(changes.map((c) => ({ id: c.project, amount: c.costImpact ?? 0, currency: c.currency })));
    const costOf = new Map(costs.projects.map((p) => [p.projectId, p.labourCost + p.otherCost]));
    const hits: RiskHit[] = [];
    for (const p of projects) {
      const id = String(p._id);
      const source = sources.find((s) => s.by.has(id));
      const sold = source?.by.get(id);
      const more = extra.has(id) ? extra.get(id) : 0;
      if (sold == null || more == null) continue;
      const budget = sold + more;
      const cost = costOf.get(id) ?? 0;
      const used = budget > 0 ? (cost / budget) * 100 : 0;
      if (used < param('warn')) continue;
      hits.push({
        ref: { type: 'project', id },
        severity: used >= 100 ? clamp01(0.85 + (used - 100) / 100) : 0.5,
        reason: `Cost ${await ctx.money(cost)} against ${await ctx.money(budget)} on the ${source!.name}${more ? ' and approved changes' : ''}: ${pct(used)} used`,
      });
    }
    return hits;
  },
});

registerRiskSignal({
  key: 'project_over_estimate',
  ring: 'projects',
  module: 'pm',
  label: 'Work over its estimates',
  description: 'More time was logged on issues than they were estimated at.',
  weight: 30,
  params: [
    { key: 'share', label: 'Over by at least (% of the estimates)', default: 15, min: 1, max: 200 },
    { key: 'hours', label: 'And at least this many hours', default: 8, min: 1, max: 1000 },
  ],
  async collect(ctx, param) {
    const estimated = (await ctx.issues()).filter((i) => (i.timeEstimateMinutes ?? 0) > 0);
    const logs = await WorkLog.aggregate<{ _id: unknown; minutes: number }>([{ $match: { issue: { $in: estimated.map((i) => i._id) } } }, { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } }]);
    const logged = new Map(logs.map((l) => [String(l._id), l.minutes]));
    return [...group(estimated, (i) => i.projectId)].flatMap(([id, list]) => {
      const total = list.reduce((s, i) => s + i.timeEstimateMinutes!, 0);
      const over = list.map((i) => (logged.get(String(i._id)) ?? 0) - i.timeEstimateMinutes!).filter((m) => m > 0);
      const minutes = over.reduce((s, m) => s + m, 0);
      const share = (minutes / total) * 100;
      if (minutes < param('hours') * 60 || share < param('share')) return [];
      return [{ ref: { type: 'project' as const, id }, severity: clamp01(0.4 + share / 100), reason: `${Math.round(minutes / 60)} hours over estimate on ${plural(over.length, 'issue')}, ${pct(share)} of all estimates` }];
    });
  },
});

registerRiskSignal({
  key: 'project_scope_creep',
  ring: 'projects',
  module: 'pm',
  label: 'Scope creep',
  description: 'Change requests that add cost or time keep coming in.',
  weight: 25,
  params: [
    { key: 'days', label: 'Looking back (days)', default: 90, min: 7, max: 365 },
    { key: 'count', label: 'Change requests', default: 2, min: 1, max: 50 },
  ],
  projectNeeds: PROJECT_PERMISSIONS.REQUIREMENT.REQUIREMENT.READ,
  async collect(ctx, param) {
    const rows = await ChangeRequest.find({
      project: { $in: (await ctx.projects()).map((p) => p._id) },
      status: { $in: ['pending', 'approved'] },
      createdAt: { $gte: new Date(ctx.now.getTime() - param('days') * DAY) },
      $or: [{ costImpact: { $gt: 0 } }, { scheduleImpactDays: { $gt: 0 } }],
    })
      .select('project scheduleImpactDays')
      .lean();
    return [...group(rows, (r) => String(r.project))].flatMap(([id, list]) => {
      if (list.length < param('count')) return [];
      const late = list.reduce((s, r) => s + Math.max(0, r.scheduleImpactDays ?? 0), 0);
      return [{ ref: { type: 'project' as const, id }, severity: clamp01(0.4 + (list.length - param('count')) * 0.15 + late / 60), reason: `${plural(list.length, 'change request')} in ${param('days')} days${late ? `, adding ${plural(late, 'day')}` : ''}` }];
    });
  },
});

registerRiskSignal({
  key: 'project_status_report',
  ring: 'projects',
  module: 'pm',
  label: 'Red status report',
  description: 'The latest published status report says the project is red, or amber.',
  weight: 50,
  params: [{ key: 'days', label: 'Reports from the last (days)', default: 45, min: 7, max: 180 }],
  projectNeeds: PROJECT_PERMISSIONS.STATUS_REPORT.STATUS_REPORT.READ,
  async collect(ctx, param) {
    const rows = await ProjectStatusReport.find({ kind: { $ne: 'recap' }, project: { $in: (await ctx.projects()).map((p) => p._id) }, publishedAt: { $gte: new Date(ctx.now.getTime() - param('days') * DAY) } })
      .select('project health publishedAt')
      .sort({ publishedAt: -1 })
      .lean();
    return [...group(rows, (r) => String(r.project))].flatMap(([id, [latest]]) =>
      latest.health === 'green' ? [] : [{ ref: { type: 'project' as const, id }, severity: latest.health === 'red' ? 1 : 0.5, reason: `Latest status report (${latest.publishedAt!.toISOString().slice(0, 10)}) is ${latest.health}` }]
    );
  },
});
