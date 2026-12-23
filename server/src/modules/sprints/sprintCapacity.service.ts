/**
 * Sprint capacity planning (AUT-123): for each person in the sprint's project, the hours (and points, where the
 * workspace sets hours per story point) they can give the sprint, next to what is assigned to them in it.
 *
 * Available hours per person = Σ over the sprint's days of daily capacity × day factor × share of their time.
 *   daily capacity — weekly capacity (resource profile, else the workspace default) over their working days per week
 *   day factor     — 0 on days off on their shift (or the company weekend without one), holidays and approved full-day
 *                    leave; 0.5 on approved half-day leave; 1 otherwise. Pending leave is reported, not deducted.
 *   share          — when they are booked on this project (hard allocations), the booked % for that day; otherwise
 *                    what their bookings on other projects leave free (100 − booked %, never below 0).
 * Committed work is the sprint's open and done leaf issues assigned to them: points as entered, hours from the time
 * estimate minus time logged, else story points × hours per story point. Issues with neither are counted separately.
 */
import mongoose from 'mongoose';
import { Sprint } from './sprint.model';
import { Issue } from '../issues/issue.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { User } from '../auth/user.model';
import { WorkLog } from '../workLogs/workLog.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { HrmsHoliday } from '../hrms/models/hrmsPolicy.model';
import { loadShiftCalendar } from '../hrms/shiftCalendar';
import { ResourceAllocation } from '../resources/models/resourceAllocation.model';
import { ResourceProfile } from '../resources/models/resourceProfile.model';
import { getResourceSettings } from '../resources/resourceSettings.service';
import { getClosedStatusNamesForProject } from '../projects/statusClassification';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A sprint without an end date is planned as two weeks. */
const DEFAULT_SPRINT_DAYS = 14;
/** Capacity is never worked out over more than this, whatever the sprint's dates say. */
const MAX_SPRINT_DAYS = 92;

const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface MemberCapacity {
  userId: string;
  name: string;
  email?: string;
  /** Not a member of the project, but has work assigned in the sprint. */
  notMember?: boolean;
  weeklyCapacityHours: number;
  workingDays: number;
  leaveDays: number;
  pendingLeaveDays: number;
  holidayDays: number;
  /** Average share of their time this project gets over the sprint (0–100). */
  sharePct: number;
  /** Where the share comes from: bookings on this project, what other bookings leave free, or no bookings at all. */
  shareSource: 'project_booking' | 'other_bookings' | 'none';
  availableHours: number;
  availablePoints: number | null;
  committedIssues: number;
  committedPoints: number;
  committedHours: number;
  /** Assigned issues with no estimate, points or default (so hours can't be counted). */
  unestimatedIssues: number;
  overHours: boolean;
  overPoints: boolean;
  /** committedHours / availableHours × 100, or null when there is no capacity. */
  loadPct: number | null;
}

export interface SprintCapacity {
  sprint: { id: string; name: string; status: string; goal?: string; startDate: string; endDate: string; datesAssumed: boolean };
  hoursPerStoryPoint: number | null;
  members: MemberCapacity[];
  unassigned: { issues: number; points: number; hours: number };
  totals: {
    availableHours: number;
    availablePoints: number | null;
    committedHours: number;
    committedPoints: number;
    overHours: boolean;
    overPoints: boolean;
    loadPct: number | null;
  };
  /** Average completed story points of the project's last three completed sprints, for points-based teams. */
  recentVelocity: number | null;
  warnings: string[];
}

type AllocRow = { userId: unknown; projectId?: unknown; percent: number; startDate: Date; endDate?: Date | null };

function coversDay(a: { startDate: Date; endDate?: Date | null }, day: Date): boolean {
  return startOfUtcDay(a.startDate) <= day && (!a.endDate || startOfUtcDay(a.endDate) >= day);
}

/** The sprint's planning window: its dates, else today (or its start) for two weeks. */
function sprintWindow(sprint: { startDate?: Date | null; endDate?: Date | null }): { from: Date; to: Date; assumed: boolean } {
  const today = startOfUtcDay(new Date());
  const from = sprint.startDate ? startOfUtcDay(sprint.startDate) : today;
  let to = sprint.endDate ? startOfUtcDay(sprint.endDate) : new Date(from.getTime() + (DEFAULT_SPRINT_DAYS - 1) * DAY_MS);
  if (to < from) to = from;
  const maxTo = new Date(from.getTime() + (MAX_SPRINT_DAYS - 1) * DAY_MS);
  if (to > maxTo) to = maxTo;
  return { from, to, assumed: !sprint.startDate || !sprint.endDate };
}

export async function getSprintCapacity(sprintId: string): Promise<SprintCapacity | null> {
  if (!mongoose.isValidObjectId(sprintId)) return null;
  const sprint = await Sprint.findById(sprintId).lean();
  if (!sprint) return null;
  const project = await Project.findById(sprint.project).select('taskflowOrganizationId').lean();
  const orgId = project?.taskflowOrganizationId ? String(project.taskflowOrganizationId) : null;
  const orgOid = orgId ? new mongoose.Types.ObjectId(orgId) : null;
  const projectId = String(sprint.project);
  const { from, to, assumed } = sprintWindow(sprint);
  const toEnd = new Date(to.getTime() + DAY_MS - 1);

  const settings = await getResourceSettings(orgId);
  const hps = settings.hoursPerStoryPoint && settings.hoursPerStoryPoint > 0 ? settings.hoursPerStoryPoint : null;

  const [memberRows, sprintIssues, closedStatuses] = await Promise.all([
    ProjectMember.find({ project: sprint.project }).select('user').lean(),
    Issue.find({ sprint: sprint._id, project: sprint.project }).select('_id assignee storyPoints timeEstimateMinutes status').lean(),
    getClosedStatusNamesForProject(projectId),
  ]);
  // Parents are left out when their sub-tasks are in the sprint too, so their own estimate isn't counted twice.
  const issueIds = sprintIssues.map((i) => i._id);
  const [parentIds, logged] = await Promise.all([
    issueIds.length ? Issue.distinct('parent', { parent: { $in: issueIds }, sprint: sprint._id }) : [],
    issueIds.length
      ? WorkLog.aggregate<{ _id: mongoose.Types.ObjectId; minutes: number }>([
          { $match: { issue: { $in: issueIds } } },
          { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } },
        ])
      : [],
  ]);
  const parentSet = new Set((parentIds as unknown[]).map(String));
  const loggedByIssue = new Map(logged.map((l) => [String(l._id), l.minutes]));
  const closed = new Set(closedStatuses);

  const userIds = new Set(memberRows.map((m) => String(m.user)));
  const memberSet = new Set(userIds);
  for (const i of sprintIssues) if (i.assignee) userIds.add(String(i.assignee));
  const userOids = [...userIds].filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));

  const [users, profiles, employees, allocations, holidays] = await Promise.all([
    User.find({ _id: { $in: userOids } }).select('name email').sort({ name: 1 }).lean(),
    orgOid ? ResourceProfile.find({ taskflowOrganizationId: orgOid, userId: { $in: userOids } }).select('userId capacityHoursPerWeek').lean() : [],
    orgOid ? HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $in: userOids } }).select('_id userId status').lean() : [],
    orgOid
      ? (ResourceAllocation.find({
          taskflowOrganizationId: orgOid,
          userId: { $in: userOids },
          softBooked: { $ne: true },
          startDate: { $lte: toEnd },
          $or: [{ endDate: null }, { endDate: { $gte: from } }],
        })
          .select('userId projectId percent startDate endDate')
          .lean() as Promise<AllocRow[]>)
      : ([] as AllocRow[]),
    orgOid
      ? HrmsHoliday.find({ taskflowOrganizationId: orgOid, optional: { $ne: true }, date: { $gte: from, $lte: toEnd } }).select('date').lean()
      : [],
  ]);

  const employeeByUser = new Map<string, string>();
  for (const e of employees) {
    // A rehired person may have an old, terminated record too: the current one decides.
    if (!employeeByUser.has(String(e.userId)) || e.status !== 'terminated') employeeByUser.set(String(e.userId), String(e._id));
  }
  const userByEmployee = new Map([...employeeByUser].map(([u, e]) => [e, u]));
  const [leaves, shiftCal] = orgOid
    ? await Promise.all([
        employeeByUser.size
          ? HrmsLeaveRequest.find({
              taskflowOrganizationId: orgOid,
              employeeId: { $in: [...employeeByUser.values()].map((id) => new mongoose.Types.ObjectId(id)) },
              status: { $in: ['approved', 'pending'] },
              startDate: { $lte: toEnd },
              endDate: { $gte: from },
            })
              .select('employeeId status startDate endDate halfDay')
              .lean()
          : [],
        loadShiftCalendar(orgOid, [...employeeByUser.values()], from, to),
      ])
    : [[], null];
  const weekendDays = new Set(shiftCal?.weekendDays ?? [0, 6]);
  const companyDaysPerWeek = Math.max(1, 7 - weekendDays.size);
  const holidayDays = new Set(holidays.map((h) => dayKey(startOfUtcDay(h.date as Date))));
  const profileByUser = new Map(profiles.map((p) => [String(p.userId), p.capacityHoursPerWeek]));

  const days: Date[] = [];
  for (let t = from.getTime(); t <= to.getTime(); t += DAY_MS) days.push(new Date(t));

  // Committed work per assignee.
  const committed = new Map<string, { issues: number; points: number; hours: number; unestimated: number }>();
  const unassigned = { issues: 0, points: 0, hours: 0 };
  for (const i of sprintIssues) {
    if (parentSet.has(String(i._id))) continue;
    const points = i.storyPoints ?? 0;
    const isClosed = closed.has(String(i.status ?? ''));
    let minutes: number | null = null;
    if (i.timeEstimateMinutes) minutes = i.timeEstimateMinutes;
    else if (i.storyPoints && hps) minutes = i.storyPoints * hps * 60;
    // Hours still to do: done work needs none, open work loses what is already logged.
    const remainingHours = minutes == null || isClosed ? 0 : Math.max(0, minutes - (loggedByIssue.get(String(i._id)) ?? 0)) / 60;
    if (!i.assignee) {
      unassigned.issues += 1;
      unassigned.points += points;
      unassigned.hours += remainingHours;
      continue;
    }
    const key = String(i.assignee);
    const row = committed.get(key) ?? { issues: 0, points: 0, hours: 0, unestimated: 0 };
    row.issues += 1;
    row.points += points;
    row.hours += remainingHours;
    if (minutes == null && !isClosed) row.unestimated += 1;
    committed.set(key, row);
  }

  const members: MemberCapacity[] = users.map((u) => {
    const uid = String(u._id);
    const weekly = profileByUser.get(uid) ?? settings.defaultCapacityHoursPerWeek;
    const employeeId = employeeByUser.get(uid);
    const myLeave = new Map<string, { half: boolean; pending: boolean }>();
    for (const l of leaves) {
      if (userByEmployee.get(String(l.employeeId)) !== uid) continue;
      for (let t = startOfUtcDay(l.startDate as Date).getTime(); t <= startOfUtcDay(l.endDate as Date).getTime(); t += DAY_MS) {
        const k = dayKey(new Date(t));
        if (myLeave.get(k)?.pending === false) continue; // approved wins over pending
        myLeave.set(k, { half: Boolean(l.halfDay), pending: l.status === 'pending' });
      }
    }
    const myAllocs = allocations.filter((a) => String(a.userId) === uid);
    const onProject = myAllocs.filter((a) => a.projectId && String(a.projectId) === projectId);
    const elsewhere = myAllocs.filter((a) => !a.projectId || String(a.projectId) !== projectId);
    const shareSource: MemberCapacity['shareSource'] = onProject.length ? 'project_booking' : elsewhere.length ? 'other_bookings' : 'none';

    let workingDays = 0;
    let leaveDays = 0;
    let pendingLeaveDays = 0;
    let holidaysHit = 0;
    let hours = 0;
    let fullHours = 0;
    for (const d of days) {
      const k = dayKey(d);
      const plan = employeeId && shiftCal ? shiftCal.dayPlan(employeeId, k) : null;
      const off = plan ? plan.off : weekendDays.has(d.getUTCDay());
      if (off) continue;
      if (holidayDays.has(k)) {
        holidaysHit += 1;
        continue;
      }
      const perWeek = plan?.shift ? Math.max(1, plan.shift.workingDays.length) : companyDaysPerWeek;
      const daily = weekly / perWeek;
      const leave = myLeave.get(k);
      let factor = 1;
      if (leave?.pending) pendingLeaveDays += leave.half ? 0.5 : 1;
      else if (leave) {
        factor = leave.half ? 0.5 : 0;
        leaveDays += leave.half ? 0.5 : 1;
      }
      workingDays += factor;
      let share = 100;
      if (onProject.length) share = onProject.filter((a) => coversDay(a, d)).reduce((s, a) => s + a.percent, 0);
      else if (elsewhere.length) share = Math.max(0, 100 - elsewhere.filter((a) => coversDay(a, d)).reduce((s, a) => s + a.percent, 0));
      share = Math.min(100, share);
      fullHours += daily * factor;
      hours += daily * factor * (share / 100);
    }

    const c = committed.get(uid) ?? { issues: 0, points: 0, hours: 0, unestimated: 0 };
    const availableHours = round1(hours);
    const availablePoints = hps ? round1(hours / hps) : null;
    const committedHours = round1(c.hours);
    return {
      userId: uid,
      name: u.name ?? u.email ?? 'Unknown',
      email: u.email,
      ...(memberSet.has(uid) ? {} : { notMember: true }),
      weeklyCapacityHours: weekly,
      workingDays: round1(workingDays),
      leaveDays,
      pendingLeaveDays,
      holidayDays: holidaysHit,
      sharePct: fullHours > 0 ? Math.round((hours / fullHours) * 100) : 0,
      shareSource,
      availableHours,
      availablePoints,
      committedIssues: c.issues,
      committedPoints: c.points,
      committedHours,
      unestimatedIssues: c.unestimated,
      overHours: committedHours > availableHours,
      overPoints: availablePoints != null && c.points > availablePoints,
      loadPct: availableHours > 0 ? Math.round((committedHours / availableHours) * 100) : null,
    };
  });

  const availableHours = round1(members.reduce((s, m) => s + m.availableHours, 0));
  const availablePoints = hps ? round1(members.reduce((s, m) => s + (m.availablePoints ?? 0), 0)) : null;
  const committedHours = round1(members.reduce((s, m) => s + m.committedHours, 0) + unassigned.hours);
  const committedPoints = members.reduce((s, m) => s + m.committedPoints, 0) + unassigned.points;

  const recent = await Sprint.find({ project: sprint.project, status: 'completed', _id: { $ne: sprint._id } })
    .sort({ endDate: -1 })
    .limit(3)
    .select('_id')
    .lean();
  let recentVelocity: number | null = null;
  if (recent.length) {
    const done = await Issue.aggregate<{ _id: mongoose.Types.ObjectId; sum: number }>([
      { $match: { sprint: { $in: recent.map((r) => r._id) }, status: { $in: closedStatuses } } },
      { $group: { _id: '$sprint', sum: { $sum: { $ifNull: ['$storyPoints', 0] } } } },
    ]);
    recentVelocity = round1(done.reduce((s, d) => s + d.sum, 0) / recent.length);
  }

  const totals = {
    availableHours,
    availablePoints,
    committedHours,
    committedPoints,
    overHours: committedHours > availableHours,
    overPoints: availablePoints != null ? committedPoints > availablePoints : recentVelocity != null && committedPoints > recentVelocity,
    loadPct: availableHours > 0 ? Math.round((committedHours / availableHours) * 100) : null,
  };

  const warnings: string[] = [];
  if (totals.overHours) warnings.push(`The sprint has ${committedHours} h of work for ${availableHours} h of capacity.`);
  if (availablePoints != null && committedPoints > availablePoints) {
    warnings.push(`The sprint has ${committedPoints} points for a capacity of ${availablePoints} points.`);
  } else if (availablePoints == null && recentVelocity != null && committedPoints > recentVelocity) {
    warnings.push(`The sprint has ${committedPoints} points, more than the ${recentVelocity} points the last sprints completed on average.`);
  }
  for (const m of members) {
    if (m.overHours) warnings.push(`${m.name} has ${m.committedHours} h assigned for ${m.availableHours} h available.`);
    else if (m.overPoints) warnings.push(`${m.name} has ${m.committedPoints} points assigned for ${m.availablePoints} points available.`);
  }

  return {
    sprint: {
      id: String(sprint._id),
      name: sprint.name,
      status: sprint.status,
      goal: sprint.goal || undefined,
      startDate: dayKey(from),
      endDate: dayKey(to),
      datesAssumed: assumed,
    },
    hoursPerStoryPoint: hps,
    members,
    unassigned: { issues: unassigned.issues, points: unassigned.points, hours: round1(unassigned.hours) },
    totals,
    recentVelocity,
    warnings,
  };
}
