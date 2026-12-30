/**
 * Hours used on a retainer or AMC (AUT-134). One calculation for the burn-down, the contract page and the
 * dashboard: time logged on the linked project's issues (and, AUT-300, more projects' and the contract's
 * tickets' linked issues) inside the contract's current billing period
 * (billable time only when the contract says so), plus the opening balance in the first period.
 */
import mongoose from 'mongoose';
import { Issue } from '../../issues/issue.model';
import { Project } from '../../projects/project.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { addMonthsUtc, startOfUtcDay } from './contractLifecycle.service';

const DAY = 24 * 60 * 60 * 1000;
const CYCLE_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, annual: 12 };
const FAR_FUTURE = new Date(Date.UTC(9999, 0, 1));

export type HoursContract = {
  _id?: unknown;
  taskflowOrganizationId?: unknown;
  projectId?: unknown;
  /** More projects whose time counts, and time on issues linked from the contract's tickets (AUT-300). */
  hoursProjectIds?: unknown[] | null;
  hoursFromTickets?: boolean | null;
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  billingCycle?: string | null;
  hoursIncluded?: number | null;
  openingHoursUsed?: number | null;
  billableOnly?: boolean | null;
};

export type Period = { from: Date; to: Date; first: boolean };

/**
 * The billing period that holds `now` (or the last one, once the contract has ended; the first one before it
 * starts). Periods follow the billing cycle from the start date; a one-time contract is one period. `to` is
 * exclusive.
 */
export function currentPeriod(c: HoursContract, now = new Date()): Period {
  const start = startOfUtcDay(new Date(c.startDate ?? now));
  const endExcl = c.endDate ? new Date(startOfUtcDay(new Date(c.endDate)).getTime() + DAY) : FAR_FUTURE;
  const months = CYCLE_MONTHS[c.billingCycle ?? ''];
  if (!months) return { from: start, to: endExcl, first: true };
  const ref = new Date(Math.min(now.getTime(), endExcl.getTime() - 1));
  let k = 0;
  if (ref.getTime() >= start.getTime()) {
    const monthsApart = (ref.getUTCFullYear() - start.getUTCFullYear()) * 12 + (ref.getUTCMonth() - start.getUTCMonth());
    k = Math.max(0, Math.floor(monthsApart / months) - 1);
    while (addMonthsUtc(start, (k + 1) * months).getTime() <= ref.getTime()) k++;
  }
  const from = addMonthsUtc(start, k * months);
  const to = new Date(Math.min(addMonthsUtc(start, (k + 1) * months).getTime(), endExcl.getTime()));
  return { from, to, first: k === 0 };
}

export type HoursUsed = {
  hoursUsed: number;
  hoursRemaining: number;
  percentUsed: number;
  periodStart: Date;
  /** Last day of the period; null for an open-ended one-time contract. */
  periodEnd: Date | null;
  loggedHours: number;
  openingHours: number;
};

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * The issues whose time counts for the contract: those of its project and of its extra projects (only projects in
 * the contract's own workspace), and the issues linked from its support tickets when it counts ticket time.
 */
async function countedIssueIds(c: HoursContract): Promise<mongoose.Types.ObjectId[]> {
  if (!c.taskflowOrganizationId) return [];
  const projectIds = [c.projectId, ...(c.hoursProjectIds ?? [])].filter((v) => v && mongoose.isValidObjectId(String(v))).map((v) => String(v));
  const ids = new Map<string, mongoose.Types.ObjectId>();
  if (projectIds.length) {
    const projects = await Project.find({ _id: { $in: [...new Set(projectIds)] }, taskflowOrganizationId: c.taskflowOrganizationId }).distinct('_id');
    // Issues first, then only their logs in the period: no scan of every workspace's logs.
    if (projects.length) for (const id of await Issue.find({ project: { $in: projects } }).distinct('_id')) ids.set(String(id), id as mongoose.Types.ObjectId);
  }
  if (c.hoursFromTickets && c._id && mongoose.isValidObjectId(String(c._id))) {
    const linked = await ServiceTicket.find({ taskflowOrganizationId: c.taskflowOrganizationId, contractId: c._id, linkedIssueId: { $ne: null } }).distinct('linkedIssueId');
    if (linked.length) {
      const inWorkspace = await Project.find({ taskflowOrganizationId: c.taskflowOrganizationId }).distinct('_id');
      for (const id of await Issue.find({ _id: { $in: linked }, project: { $in: inWorkspace } }).distinct('_id')) ids.set(String(id), id as mongoose.Types.ObjectId);
    }
  }
  return [...ids.values()];
}

/** Hours used in the current period. Only projects in the contract's own workspace count. */
export async function hoursUsedFor(c: HoursContract, now = new Date()): Promise<HoursUsed> {
  const period = currentPeriod(c, now);
  let minutes = 0;
  const issueIds = await countedIssueIds(c);
  if (issueIds.length) {
    const rows = await WorkLog.aggregate<{ total: number }>([
      {
        $match: {
          issue: { $in: issueIds },
          date: { $gte: period.from, $lt: period.to },
          ...(c.billableOnly ? { billable: true } : {}),
        },
      },
      { $group: { _id: null, total: { $sum: '$minutesSpent' } } },
    ]);
    minutes = rows[0]?.total ?? 0;
  }
  const loggedHours = minutes / 60;
  const openingHours = period.first ? Math.max(0, Number(c.openingHoursUsed) || 0) : 0;
  const used = loggedHours + openingHours;
  const included = c.hoursIncluded ?? 0;
  return {
    hoursUsed: round1(used),
    hoursRemaining: Math.max(0, round1(included - used)),
    percentUsed: included > 0 ? Math.round((used / included) * 100) : 0,
    periodStart: period.from,
    periodEnd: period.to.getTime() >= FAR_FUTURE.getTime() ? null : new Date(period.to.getTime() - DAY),
    loggedHours: round1(loggedHours),
    openingHours: round1(openingHours),
  };
}
