/**
 * Project schedule and budget (AUT-126): start and target end dates, a phase from the workspace's list,
 * a budget in hours and/or money, and planned vs actual figures.
 *
 * - Logged hours come from work logs on the project's issues (all time).
 * - Cost is logged hours × each person's hourly cost (explicit rate, else CTC ÷ standard hours), as on the
 *   profitability report. People without an employee record count as unrated (no cost).
 * - Remaining work is the remaining estimate of open issues that have no sub-tasks (AUT-127: the remaining time
 *   set on the issue, else its time estimate minus time logged), or story points × the workspace's hours per
 *   point, or the default task hours.
 * - The forecast finish divides the remaining hours by the hours logged per working day over the last 28 days,
 *   counted in working days (the company weekend).
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { Issue } from '../issues/issue.model';
import { timeOf } from '../issues/issueTime.service';
import { WorkLog } from '../workLogs/workLog.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { getHrSettings, hourlyCost } from '../hrms/policy.service';
import { getResourceSettings } from '../resources/resourceSettings.service';
import { Project } from './project.model';
import { getClosedStatusNamesFromStatuses } from './statusClassification';
import { LEGACY_CLOSED_STATUS_NAMES } from '../../shared/projectStatuses';

const DAY = 86_400_000;
const VELOCITY_DAYS = 28;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const dayKey = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

export const DEFAULT_PROJECT_PHASES = ['Initiation', 'Planning', 'Execution', 'Monitoring', 'Closing'];

/** The workspace's list of project phases (AUT-126). */
const projectPhaseSettingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    phases: { type: [String], default: undefined },
  },
  { timestamps: true }
);
export const ProjectPhaseSettings =
  (mongoose.models.ProjectPhaseSettings as mongoose.Model<{ taskflowOrganizationId: mongoose.Types.ObjectId; phases?: string[] }>) ??
  mongoose.model('ProjectPhaseSettings', projectPhaseSettingsSchema);

export async function getPhases(workspaceId: string): Promise<string[]> {
  const doc = await ProjectPhaseSettings.findOne({ taskflowOrganizationId: workspaceId }).lean();
  return doc?.phases?.length ? doc.phases : DEFAULT_PROJECT_PHASES;
}

export async function setPhases(workspaceId: string, phases: string[]): Promise<string[]> {
  const clean: string[] = [];
  for (const raw of phases) {
    const name = String(raw ?? '').trim().slice(0, 40);
    if (name && !clean.some((p) => p.toLowerCase() === name.toLowerCase())) clean.push(name);
  }
  if (!clean.length) throw new ApiError(400, 'Add at least one phase');
  if (clean.length > 20) throw new ApiError(400, 'Use at most 20 phases');
  await ProjectPhaseSettings.updateOne({ taskflowOrganizationId: workspaceId }, { $set: { phases: clean } }, { upsert: true });
  return clean;
}

type PlanProject = {
  _id: unknown;
  statuses?: Array<{ name?: string; isClosed?: boolean }>;
  startDate?: Date | null;
  targetEndDate?: Date | null;
  phase?: string | null;
  budgetHours?: number | null;
  budgetAmount?: number | null;
  budgetCurrency?: string | null;
};

export interface ProjectPlanSummary {
  startDate: string | null;
  targetEndDate: string | null;
  phase: string | null;
  budgetHours: number | null;
  budgetAmount: number | null;
  budgetCurrency: string | null;
  loggedHours: number;
  /** Logged hours as a % of the hour budget; null without one. */
  hoursBurnPct: number | null;
  /** Labour cost of the logged hours; only when cost was asked for. */
  cost?: number;
  /** Cost as a % of the money budget; only when cost was asked for and there is a money budget. */
  moneyBurnPct?: number | null;
  /** Hours logged by people without a cost rate (cost counted as 0); only with cost. */
  unratedHours?: number;
  remainingHours: number;
  openIssues: number;
  /** Open issues with no estimate, no points and no default hours to fall back on. */
  unestimatedOpen: number;
  /** Hours logged per working day over the last 28 days. */
  hoursPerDay: number;
  forecastFinish: string | null;
  /** Days the forecast finish is after the target end (negative = ahead). */
  forecastSlipDays: number | null;
  /** Days past the target end with work still open. */
  daysLate: number | null;
  late: boolean;
  overBudget: boolean;
  /** Ok, at risk (forecast late or 90% of a budget used) or off track (late or over budget); null with no plan. */
  planHealth: 'ok' | 'at_risk' | 'off_track' | null;
}

function addWorkingDays(from: Date, days: number, weekend: Set<number>): Date {
  const d = new Date(from);
  let left = Math.ceil(days);
  // Guard against a workspace with every day marked as weekend.
  if (weekend.size >= 7) return new Date(from.getTime() + left * DAY);
  while (left > 0) {
    d.setTime(d.getTime() + DAY);
    if (!weekend.has(d.getUTCDay())) left -= 1;
  }
  return d;
}

function countWorkingDays(from: Date, to: Date, weekend: Set<number>): number {
  let n = 0;
  for (let t = from.getTime(); t < to.getTime(); t += DAY) if (!weekend.has(new Date(t).getUTCDay())) n += 1;
  return n;
}

/**
 * Planned vs actual for each project. Pass `includeCost` only for people allowed to see labour cost; without it
 * the money budget still counts towards `overBudget` but no cost figure is returned.
 */
export async function planSummaries(
  projects: PlanProject[],
  workspaceId: string,
  opts: { includeCost?: boolean; now?: Date } = {}
): Promise<Map<string, ProjectPlanSummary>> {
  const out = new Map<string, ProjectPlanSummary>();
  if (!projects.length) return out;
  const now = opts.now ?? new Date();
  const today = startOfUtcDay(now);
  const ids = projects.map((p) => p._id as mongoose.Types.ObjectId);
  const needsCost = Boolean(opts.includeCost) || projects.some((p) => p.budgetAmount != null);

  const [issues, hr, resource] = await Promise.all([
    Issue.find({ project: { $in: ids } }).select('project status parent timeEstimateMinutes remainingEstimateMinutes storyPoints').lean(),
    getHrSettings(workspaceId),
    getResourceSettings(workspaceId),
  ]);
  const weekend = new Set<number>(((hr as { weekendDays?: number[] }).weekendDays ?? [0, 6]).map(Number));
  const issueIds = issues.map((i) => i._id);
  const [byIssue, byAuthor, recent] = await Promise.all([
    issueIds.length
      ? WorkLog.aggregate<{ _id: mongoose.Types.ObjectId; minutes: number }>([
          { $match: { issue: { $in: issueIds } } },
          { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } },
        ])
      : [],
    needsCost && issueIds.length
      ? WorkLog.aggregate<{ _id: { issue: mongoose.Types.ObjectId; author: mongoose.Types.ObjectId }; minutes: number }>([
          { $match: { issue: { $in: issueIds } } },
          { $group: { _id: { issue: '$issue', author: '$author' }, minutes: { $sum: '$minutesSpent' } } },
        ])
      : [],
    issueIds.length
      ? WorkLog.aggregate<{ _id: mongoose.Types.ObjectId; minutes: number }>([
          { $match: { issue: { $in: issueIds }, date: { $gte: new Date(today.getTime() - VELOCITY_DAYS * DAY), $lt: new Date(today.getTime() + DAY) } } },
          { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } },
        ])
      : [],
  ]);
  const loggedByIssue = new Map(byIssue.map((r) => [String(r._id), r.minutes]));
  const recentByIssue = new Map(recent.map((r) => [String(r._id), r.minutes]));

  let rateByUser = new Map<string, number>();
  if (needsCost) {
    const employees = await HrmsEmployee.find({ taskflowOrganizationId: workspaceId, userId: { $ne: null } })
      .select('userId annualCtc hourlyCostRate')
      .lean();
    rateByUser = new Map(employees.map((e) => [String(e.userId), hourlyCost(e, hr as { standardHoursPerDay?: number; workingDaysPerYear?: number })]));
  }
  const issueProject = new Map(issues.map((i) => [String(i._id), String(i.project)]));
  const costByProject = new Map<string, { cost: number; unrated: number }>();
  for (const r of byAuthor) {
    const pid = issueProject.get(String(r._id.issue));
    if (!pid) continue;
    const c = costByProject.get(pid) ?? { cost: 0, unrated: 0 };
    const rate = rateByUser.get(String(r._id.author));
    if (rate === undefined) c.unrated += r.minutes;
    else c.cost += (rate * r.minutes) / 60;
    costByProject.set(pid, c);
  }

  const parents = new Set(issues.filter((i) => i.parent).map((i) => String(i.parent)));
  const hps = resource.hoursPerStoryPoint && resource.hoursPerStoryPoint > 0 ? resource.hoursPerStoryPoint : null;
  const defaultHours = resource.defaultTaskHours && resource.defaultTaskHours > 0 ? resource.defaultTaskHours : null;
  const velocityDays = Math.max(1, countWorkingDays(new Date(today.getTime() - VELOCITY_DAYS * DAY + DAY), new Date(today.getTime() + DAY), weekend));

  for (const p of projects) {
    const pid = String(p._id);
    const closed = new Set(getClosedStatusNamesFromStatuses(p.statuses ?? []));
    if (!closed.size) LEGACY_CLOSED_STATUS_NAMES.forEach((s) => closed.add(s));
    const mine = issues.filter((i) => String(i.project) === pid);
    let loggedMin = 0;
    let recentMin = 0;
    let remainingMin = 0;
    let openIssues = 0;
    let unestimatedOpen = 0;
    for (const i of mine) {
      const id = String(i._id);
      const logged = loggedByIssue.get(id) ?? 0;
      loggedMin += logged;
      recentMin += recentByIssue.get(id) ?? 0;
      if (closed.has(String(i.status ?? ''))) continue;
      openIssues += 1;
      // A parent's work is in its sub-tasks; counting both would count it twice.
      if (parents.has(id)) continue;
      // The remaining estimate (AUT-127) when there is one, else the original minus time logged.
      const left = timeOf(i, logged).remainingMinutes;
      if (left != null) remainingMin += left;
      else if (hps && Number(i.storyPoints) > 0) remainingMin += Math.max(0, Number(i.storyPoints) * hps * 60 - logged);
      else if (defaultHours) remainingMin += Math.max(0, defaultHours * 60 - logged);
      else unestimatedOpen += 1;
    }
    const loggedHours = loggedMin / 60;
    const remainingHours = remainingMin / 60;
    const hoursPerDay = recentMin / 60 / velocityDays;
    const forecast =
      openIssues === 0 ? null : remainingHours === 0 ? (unestimatedOpen ? null : today) : hoursPerDay > 0 ? addWorkingDays(today, remainingHours / hoursPerDay, weekend) : null;
    const target = p.targetEndDate ? startOfUtcDay(new Date(p.targetEndDate)) : null;
    const daysLate = target && openIssues > 0 && today > target ? Math.round((today.getTime() - target.getTime()) / DAY) : null;
    const forecastSlipDays = target && forecast ? Math.round((forecast.getTime() - target.getTime()) / DAY) : null;
    const hoursBurnPct = p.budgetHours && p.budgetHours > 0 ? round1((loggedHours / p.budgetHours) * 100) : null;
    const c = costByProject.get(pid) ?? { cost: 0, unrated: 0 };
    const moneyBurnPct = p.budgetAmount && p.budgetAmount > 0 ? round1((c.cost / p.budgetAmount) * 100) : null;
    const overBudget = (hoursBurnPct ?? 0) > 100 || (moneyBurnPct ?? 0) > 100;
    const late = daysLate != null && daysLate > 0;
    const hasPlan = Boolean(p.targetEndDate || p.budgetHours || p.budgetAmount);
    const planHealth: ProjectPlanSummary['planHealth'] = !hasPlan
      ? null
      : late || overBudget
        ? 'off_track'
        : (forecastSlipDays ?? 0) > 0 || (openIssues > 0 && ((hoursBurnPct ?? 0) >= 90 || (moneyBurnPct ?? 0) >= 90))
          ? 'at_risk'
          : 'ok';
    out.set(pid, {
      startDate: dayKey(p.startDate),
      targetEndDate: dayKey(p.targetEndDate),
      phase: p.phase ?? null,
      budgetHours: p.budgetHours ?? null,
      budgetAmount: p.budgetAmount ?? null,
      budgetCurrency: p.budgetCurrency ?? null,
      loggedHours: round1(loggedHours),
      hoursBurnPct,
      ...(opts.includeCost ? { cost: round2(c.cost), moneyBurnPct, unratedHours: round1(c.unrated / 60) } : {}),
      remainingHours: round1(remainingHours),
      openIssues,
      unestimatedOpen,
      hoursPerDay: round1(hoursPerDay),
      forecastFinish: dayKey(forecast),
      forecastSlipDays,
      daysLate,
      late,
      overBudget,
      planHealth,
    });
  }
  return out;
}

export interface PlanInput {
  startDate?: string | null;
  targetEndDate?: string | null;
  phase?: string | null;
  budgetHours?: number | null;
  budgetAmount?: number | null;
  budgetCurrency?: string | null;
  reason?: string;
}

/** Fields whose change needs a reason once they hold a value. */
const REASON_FIELDS = ['startDate', 'targetEndDate', 'budgetHours', 'budgetAmount', 'budgetCurrency'] as const;
const PLAN_FIELDS = [...REASON_FIELDS, 'phase'] as const;

function normalise(field: (typeof PLAN_FIELDS)[number], value: unknown): string | number | null {
  if (value === undefined || value === null || value === '') return null;
  if (field === 'startDate' || field === 'targetEndDate') return dayKey(new Date(value as string));
  if (field === 'budgetHours' || field === 'budgetAmount') return Number(value);
  if (field === 'budgetCurrency') return String(value).trim().toUpperCase();
  return String(value).trim();
}

/** Changes a project's schedule, phase or budget, recording each change (with a reason where needed) and auditing it. */
export async function updatePlan(projectId: string, workspaceId: string, input: PlanInput, actorId: string, ip?: string) {
  const current = await Project.findOne({ _id: projectId, taskflowOrganizationId: workspaceId })
    .select('name key startDate targetEndDate phase budgetHours budgetAmount budgetCurrency')
    .lean<Record<string, unknown>>();
  if (!current) throw new ApiError(404, 'Project not found');

  const next: Record<string, string | number | null> = {};
  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  for (const f of PLAN_FIELDS) {
    if (input[f] === undefined) continue;
    const from = normalise(f, current[f]);
    const to = normalise(f, input[f]);
    if (from === to) continue;
    next[f] = to;
    changes.push({ field: f, from, to });
  }
  const after = (f: (typeof PLAN_FIELDS)[number]) => (f in next ? next[f] : normalise(f, current[f]));
  const start = after('startDate');
  const end = after('targetEndDate');
  if (start && end && String(end) < String(start)) throw new ApiError(400, 'The target end date can’t be before the start date');
  if ('phase' in next && next.phase) {
    const phases = await getPhases(workspaceId);
    const match = phases.find((p) => p.toLowerCase() === String(next.phase).toLowerCase());
    if (!match) throw new ApiError(400, `Phase must be one of: ${phases.join(', ')}`);
    next.phase = match;
    changes.find((c) => c.field === 'phase')!.to = match;
  }
  if (after('budgetAmount') != null && !after('budgetCurrency')) throw new ApiError(400, 'Choose the currency of the money budget');
  if (!changes.length) return { changed: false };

  const reason = (input.reason ?? '').trim();
  const needsReason = changes.some((c) => (REASON_FIELDS as readonly string[]).includes(c.field) && c.from !== null);
  if (needsReason && !reason) throw new ApiError(400, 'Give a reason for changing the dates or the budget');

  const $set: Record<string, unknown> = {};
  for (const [f, v] of Object.entries(next)) {
    $set[f] = (f === 'startDate' || f === 'targetEndDate') && v ? new Date(`${v}T00:00:00.000Z`) : v;
  }
  const entry = { at: new Date(), by: new mongoose.Types.ObjectId(actorId), changes, ...(reason ? { reason: reason.slice(0, 500) } : {}) };
  await Project.updateOne({ _id: projectId }, { $set, $push: { planChanges: { $each: [entry], $slice: -200 } } });
  logAudit({
    userId: actorId,
    action: 'project.plan_changed',
    resourceType: 'project',
    resourceId: projectId,
    projectId,
    meta: { name: current.name, key: current.key, changes, reason: reason || undefined },
    ip,
  });
  return { changed: true };
}

/** The plan, actuals and change history for one project. */
export async function getPlan(projectId: string, workspaceId: string, opts: { includeCost?: boolean } = {}) {
  const project = await Project.findOne({ _id: projectId, taskflowOrganizationId: workspaceId })
    .select('statuses startDate targetEndDate phase budgetHours budgetAmount budgetCurrency planChanges')
    .populate('planChanges.by', 'name')
    .lean<PlanProject & { planChanges?: Array<{ at: Date; by?: { _id?: unknown; name?: string } | null; changes: unknown[]; reason?: string }> }>();
  if (!project) throw new ApiError(404, 'Project not found');
  const [summary, phases] = await Promise.all([planSummaries([project], workspaceId, opts), getPhases(workspaceId)]);
  const history = (project.planChanges ?? [])
    .slice(-50)
    .reverse()
    .map((h) => ({
      at: h.at,
      by: h.by && typeof h.by === 'object' ? { id: String(h.by._id ?? ''), name: h.by.name ?? '' } : null,
      changes: h.changes,
      reason: h.reason ?? null,
    }));
  return { ...summary.get(String(project._id))!, phases, costVisible: Boolean(opts.includeCost), history };
}
