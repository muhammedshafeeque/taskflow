/** Timesheet autopilot (AUT-109): reads what a person did in a week, suggests entries, and logs the ones they accept. */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { getProjectPermissionsForUser } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { User } from '../auth/user.model';
import { CalendarEvent } from '../calendar/models/calendarEvent.model';
import { Comment } from '../comments/comment.model';
import { calendarDay } from '../hrms/lossOfPay';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { HrmsHoliday, HrmsSettings } from '../hrms/models/hrmsPolicy.model';
import { wallClock, zonedToUtc } from '../hrms/punchTime';
import { loadShiftCalendar, shiftMinutes } from '../hrms/shiftCalendar';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { Project } from '../projects/project.model';
import { getClosedStatusNamesFromStatuses } from '../projects/statusClassification';
import { getProjectObjectIdsInWorkspace } from '../projects/workspaceProjectAccess';
import { ResourceAllocation } from '../resources/models/resourceAllocation.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { StageEstimate } from '../stageEstimates/stageEstimate.model';
import { companyZone } from '../users/exceptions.service';
import { TimesheetSubmission, weekStartOf } from './timesheetApproval';
import { buildDay, DEFAULT_WEIGHTS, quietHalf, STEP, type DayMeeting, type DraftWeights, type Signal } from './timesheetDraft';
import { WorkLog } from './workLog.model';
import * as workLogs from './workLogs.service';

const DAY = 86_400_000;
const CREATE = PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG.CREATE;

/** The name a person commits under, so commits that mention an issue can be matched to them. */
const preferenceSchema = new Schema({ userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true }, githubName: { type: String, default: '' } }, { timestamps: true });
export const TimesheetPreference = mongoose.model('TimesheetPreference', preferenceSchema);

export interface Person {
  id: string;
  permissions?: string[];
  orgId?: string;
}
const oid = (id: string) => new mongoose.Types.ObjectId(id);
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const same = (a: unknown, b: unknown) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function orgOf(p: Person): string {
  if (!p.orgId) throw new ApiError(400, 'Choose a workspace first');
  return p.orgId;
}

function weekOf(raw: unknown, today: string): Date {
  if (raw !== undefined && raw !== '' && !isDay(raw)) throw new ApiError(400, 'The week must be a date such as 2026-12-14');
  return weekStartOf(new Date(`${(raw as string) || today}T00:00:00Z`));
}

function weightsFrom(s: Record<string, unknown> | null): DraftWeights {
  const own = (s?.timesheetDraft ?? {}) as Partial<DraftWeights>;
  return Object.fromEntries(Object.entries(DEFAULT_WEIGHTS).map(([k, v]) => [k, own[k as keyof DraftWeights] ?? v])) as unknown as DraftWeights;
}

/** The projects of the workspace this person sees, and which of them they may log time in. */
async function loggable(p: Person) {
  const ids = await getProjectObjectIdsInWorkspace(p.id, orgOf(p));
  const projects = await Project.find({ _id: { $in: ids } }).select('name key statuses githubRepo').lean();
  const allowed = new Set<string>();
  await Promise.all(
    projects.map(async (x) => {
      if (userHasPermission(await getProjectPermissionsForUser(String(x._id), p.id, p.permissions, p.orgId), CREATE)) allowed.add(String(x._id));
    })
  );
  return { projects: new Map(projects.map((x) => [String(x._id), x])), allowed };
}

export async function weekDraft(p: Person, rawWeek?: unknown) {
  const org = oid(orgOf(p));
  const me = oid(p.id);
  const zone = await companyZone(org);
  const today = wallClock(new Date(), zone).ymd;
  const week = weekOf(rawWeek, today);
  const days = Array.from({ length: 7 }, (_, i) => new Date(week.getTime() + i * DAY).toISOString().slice(0, 10));
  const end = new Date(week.getTime() + 7 * DAY);
  // The week on the company's clock: an evening commit belongs to the day it was made there.
  const from = zonedToUtc(days[0], 0, 0, 0, zone);
  const to = zonedToUtc(end.toISOString().slice(0, 10), 0, 0, 0, zone);
  const inWeek = { $gte: from, $lt: to };

  const [submission, settings, preference, user, employee, access, logs] = await Promise.all([
    TimesheetSubmission.findOne({ userId: me, weekStart: week }).select('status').lean(),
    HrmsSettings.findOne({ taskflowOrganizationId: org }).lean(),
    TimesheetPreference.findOne({ userId: me }).lean(),
    User.findById(me).select('name').lean(),
    HrmsEmployee.findOne({ taskflowOrganizationId: org, userId: me }).select('location').lean(),
    loggable(p),
    WorkLog.find({ author: me, date: { $gte: week, $lt: end } }).select('issue date minutesSpent description draftKey').lean(),
  ]);
  const { projects, allowed } = access;
  const projectIds = [...projects.keys()].map(oid);
  const weights = weightsFrom(settings as Record<string, unknown> | null);

  const [history, comments, committed, tickets, events, allocations, holidays, leaves, shifts] = await Promise.all([
    IssueHistory.find({ author: me, action: { $in: ['created', 'field_change'] }, $or: [{ activityAt: inWeek }, { activityAt: null, createdAt: inWeek }] }).sort({ createdAt: 1 }).limit(2000).lean(),
    Comment.find({ author: me, createdAt: inWeek, portalAuthorName: null }).select('issue createdAt').limit(1000).lean(),
    Issue.find({ project: { $in: projectIds }, devLinks: { $elemMatch: { at: inWeek } } }).select('project devLinks').limit(1000).lean(),
    ServiceTicket.find({
      taskflowOrganizationId: org,
      $or: [{ comments: { $elemMatch: { authorId: me, createdAt: inWeek } } }, { escalations: { $elemMatch: { byId: me, at: inWeek } } }, { assigneeId: me, resolvedAt: inWeek }],
    }).select('subject projectId linkedIssueId comments escalations assigneeId resolvedAt').limit(500).lean(),
    CalendarEvent.find({ taskflowOrganizationId: org, allDay: { $ne: true }, start: inWeek, end: { $ne: null }, $or: [{ attendeeIds: me }, { ownerId: me }] }).select('title start end projectId').lean(),
    ResourceAllocation.find({ taskflowOrganizationId: org, userId: me, softBooked: { $ne: true }, projectId: { $in: projectIds }, startDate: { $lt: end }, $or: [{ endDate: null }, { endDate: { $gte: week } }] }).lean(),
    HrmsHoliday.find({ taskflowOrganizationId: org, optional: { $ne: true }, date: { $gte: new Date(week.getTime() - DAY), $lt: end } }).lean(),
    employee ? HrmsLeaveRequest.find({ employeeId: employee._id, status: 'approved', startDate: { $lt: end }, endDate: { $gte: new Date(week.getTime() - DAY) } }).select('startDate endDate halfDay').lean() : [],
    loadShiftCalendar(org, employee ? [employee._id] : [], week, end),
  ]);

  // Recurring meetings go on the issue their time went on last time.
  const before = events.length ? await WorkLog.find({ author: me, description: { $in: [...new Set(events.map((e) => e.title))] }, date: { $gte: new Date(week.getTime() - 90 * DAY), $lt: end } }).sort({ date: 1 }).select('description issue').lean() : [];
  const meetingIssue = new Map(before.map((l) => [l.description ?? '', String(l.issue)]));

  // Planned time without activity goes on the person's most recently changed open issue in the project.
  const plannedIds = [...new Set(allocations.map((a) => String(a.projectId)))].filter((id) => allowed.has(id));
  const mine = plannedIds.length ? await Issue.find({ project: { $in: plannedIds.map(oid) }, assignee: me }).sort({ updatedAt: -1 }).select('project status').limit(500).lean() : [];
  const fallback = (projectId: string): string | null => {
    const statuses = (projects.get(projectId)?.statuses ?? []) as Array<{ name: string; isClosed?: boolean; userInLane?: string }>;
    const closed = new Set(getClosedStatusNamesFromStatuses(statuses));
    const open = mine.filter((i) => String(i.project) === projectId && !closed.has(i.status));
    const active = open.find((i) => statuses.some((s) => s.name === i.status && s.userInLane));
    return active || open[0] ? String((active ?? open[0])._id) : null;
  };

  const issueIds = new Set<string>([...history, ...comments, ...logs].map((x) => String(x.issue)));
  for (const i of [...committed, ...mine]) issueIds.add(String(i._id));
  for (const t of tickets) if (t.linkedIssueId) issueIds.add(String(t.linkedIssueId));
  for (const id of meetingIssue.values()) issueIds.add(id);
  const issues = new Map(
    (await Issue.find({ _id: { $in: [...issueIds].map(oid) }, project: { $in: projectIds } }).select('key title project status').lean()).map((i) => [String(i._id), i])
  );

  // ── What the person did, per day ───────────────────────────────────────────
  const signals = new Map<string, Signal[]>(days.map((d) => [d, []]));
  const add = (at: Date, s: Omit<Signal, 'at'>) => {
    const w = wallClock(new Date(at), zone);
    signals.get(w.ymd)?.push({ ...s, at: w.minutes });
  };
  const onIssue = (id: unknown) => {
    const issue = issues.get(String(id));
    return issue ? { issueId: String(issue._id), projectId: String(issue.project) } : null;
  };
  for (const h of history) {
    const ref = onIssue(h.issue);
    // A merged pull request moves issues in the reporter's name: not something they did.
    if (!ref || h.field === 'worklogOverrun' || (h.field === 'status' && /\(PR \S+ merged\)$/.test(String(h.toValue ?? '')))) continue;
    const at = h.activityAt ?? h.createdAt;
    if (h.action === 'created') add(at, { kind: 'update', ...ref });
    else if (h.field === 'status') add(at, { kind: 'status', text: `moved to ${String(h.toValue ?? '')}`, ...ref });
    else add(at, { kind: 'update', ...ref });
  }
  for (const c of comments) {
    const ref = onIssue(c.issue);
    if (ref) add(c.createdAt, { kind: 'comment', ...ref });
  }
  for (const i of committed) {
    for (const l of i.devLinks ?? []) {
      const at = new Date(l.at);
      if (at < from || at >= to || !(same(l.author, preference?.githubName) || same(l.author, user?.name))) continue;
      const ref = { issueId: String(i._id), projectId: String(i.project) };
      if (l.kind === 'commit') add(at, { kind: 'commit', ...ref });
      else add(at, { kind: 'pr', text: `pull request ${l.ref}${l.state === 'merged' ? ' merged' : ''}`, ...ref });
    }
  }
  for (const t of tickets) {
    const linked = t.linkedIssueId ? onIssue(t.linkedIssueId) : null;
    const ref = linked ?? { issueId: null, projectId: t.projectId && projects.has(String(t.projectId)) ? String(t.projectId) : null };
    const base = { kind: 'ticket' as const, ticketId: String(t._id), ...ref };
    const mineAt = (d?: Date | null) => !!d && new Date(d) >= from && new Date(d) < to;
    for (const c of t.comments ?? []) if (String(c.authorId) === p.id && mineAt(c.createdAt)) add(c.createdAt, { ...base, text: `replied on ticket "${t.subject}"` });
    for (const e of t.escalations ?? []) if (String(e.byId) === p.id && mineAt(e.at)) add(e.at, { ...base, text: `escalated ticket "${t.subject}"` });
    if (String(t.assigneeId) === p.id && mineAt(t.resolvedAt)) add(t.resolvedAt!, { ...base, text: `resolved ticket "${t.subject}"` });
  }

  // ── Each day ───────────────────────────────────────────────────────────────
  const workdays = Math.max(1, 7 - shifts.weekendDays.length);
  const usual = Math.round(((settings?.expectedWeeklyHours ?? 40) * 60) / workdays);
  const clock = (t?: string | null) => (t && /^\d\d:\d\d$/.test(t) ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null);
  const locked = submission && submission.status !== 'rejected' ? submission.status : null;

  const out = days.map((date) => {
    const at = new Date(`${date}T00:00:00Z`);
    const plan = shifts.dayPlan(employee?._id, date);
    const holiday = holidays.find((h) => calendarDay(h.date) === date && (!h.location || h.location === (employee?.location ?? '')));
    const away = leaves.filter((l) => calendarDay(l.startDate) <= date && calendarDay(l.endDate) >= date).reduce((sum, l) => sum + (l.halfDay ? 0.5 : 1), 0);
    const off = plan.off ? 'Day off' : holiday ? `Holiday: ${holiday.name}` : away >= 1 ? 'On leave' : null;
    const full = plan.shift ? shiftMinutes(plan.shift) : usual;
    const target = off ? 0 : away ? Math.round(full / 2) : full;
    const dayLogs = logs.filter((l) => l.date.toISOString().slice(0, 10) === date);
    const found = signals.get(date)!;
    const notes: string[] = [];
    if (away === 0.5 && !off) notes.push('Half day of leave');

    const done = new Set(dayLogs.map((l) => String(l.issue)));
    const doneKeys = new Set(dayLogs.map((l) => l.draftKey).filter(Boolean));
    const open = found.filter((s) => (s.issueId ? !done.has(s.issueId) && !doneKeys.has(`issue:${s.issueId}:${date}`) : !doneKeys.has(`ticket:${s.ticketId}:${date}`)));
    const closedOff = [...new Set(open.filter((s) => s.projectId && s.issueId && !allowed.has(s.projectId)).map((s) => issues.get(s.issueId!)!.key))];
    if (closedOff.length) notes.push(`You can't log time in the project of ${closedOff.join(', ')}. Ask its lead for access.`);
    if (off && open.length) notes.push(`You were active on ${[...new Set(open.map((s) => (s.issueId ? issues.get(s.issueId)!.key : 'a ticket')))].join(', ')}. If you worked, log that time on the issue.`);

    const meetings: DayMeeting[] = events
      .filter((e) => wallClock(e.start, zone).ymd === date && !doneKeys.has(`meeting:${e._id}:${date}`) && !dayLogs.some((l) => l.description === e.title))
      .map((e) => {
        const last = onIssue(meetingIssue.get(e.title));
        const projectId = e.projectId && projects.has(String(e.projectId)) ? String(e.projectId) : null;
        const known = last && allowed.has(last.projectId) && (!projectId || last.projectId === projectId) ? last : null;
        return { id: String(e._id), title: e.title, at: wallClock(e.start, zone).minutes, minutes: Math.min(12 * 60, Math.round((e.end!.getTime() - e.start.getTime()) / 60_000)), issueId: known?.issueId ?? null, projectId: known?.projectId ?? projectId };
      })
      .filter((m) => m.minutes > 0);

    const logged = new Map<string, number>();
    for (const l of dayLogs) {
      const key = String(issues.get(String(l.issue))?.project ?? '');
      logged.set(key, (logged.get(key) ?? 0) + l.minutesSpent);
    }
    const loggedMinutes = [...logged.values()].reduce((a, b) => a + b, 0);
    const today_ = allocations.filter((a) => allowed.has(String(a.projectId)) && calendarDay(a.startDate) <= date && (!a.endDate || calendarDay(a.endDate) >= date));
    const planned = [...new Set(today_.map((a) => String(a.projectId)))]
      .filter((id) => !doneKeys.has(`planned:${id}:${date}`))
      .map((id) => ({ projectId: id, projectName: projects.get(id)!.name, percent: Math.min(100, today_.filter((a) => String(a.projectId) === id).reduce((s, a) => s + a.percent, 0)), fallbackIssueId: fallback(id) }));

    const suggest = !locked && !off && date <= today && loggedMinutes < target;
    const entries = suggest
      ? buildDay({ date, target, logged, meetings, signals: open.filter((s) => !s.projectId || !s.issueId || allowed.has(s.projectId)), planned, weights })
      : [];
    const middayOf = (a: number | null, b: number | null) => (a !== null && b !== null && b > a ? (a + b) / 2 : 13 * 60);
    const midday = plan.shift ? middayOf(clock(plan.shift.startTime), clock(plan.shift.endTime)) : middayOf(clock(settings?.defaultStartTime), clock(settings?.defaultEndTime));
    return {
      date,
      state: (off ? 'off' : date > today ? 'future' : 'work') as 'off' | 'future' | 'work',
      offReason: off,
      target,
      logged: loggedMinutes,
      quiet: suggest ? quietHalf([...found.map((s) => s.at), ...meetings.map((m) => m.at)], midday) : null,
      notes,
      entries: entries.map((e) => {
        const billing = today_.filter((a) => String(a.projectId) === e.projectId);
        return { ...e, issue: null as null | { id: string; key: string; title: string; projectId: string }, projectName: e.projectId ? (projects.get(e.projectId)?.name ?? null) : null, billable: !billing.length || billing.some((a) => a.billable), lane: null as Lane };
      }),
      at,
    };
  });

  const lanes = await lanesFor(p.id, [...new Set(out.flatMap((d) => d.entries.map((e) => e.issueId)).filter(Boolean))] as string[], issues, projects);
  return {
    weekStart: days[0],
    today,
    status: submission?.status ?? null,
    githubName: preference?.githubName ?? '',
    usesGithub: [...projects.values()].some((x) => x.githubRepo),
    step: STEP,
    days: out.map(({ at: _at, ...d }) => ({
      ...d,
      entries: d.entries.map((e) => {
        const i = e.issueId ? issues.get(e.issueId) : undefined;
        return { ...e, issue: i ? { id: e.issueId!, key: i.key, title: i.title, projectId: String(i.project) } : null, lane: (e.issueId && lanes.get(e.issueId)) || null };
      }),
    })),
  };
}

type Lane = { id: string; left: number } | null;

/** Stage estimates: the lane this person's time counts towards, and what is left of its approved estimate. */
async function lanesFor(userId: string, issueIds: string[], issues: Map<string, { status?: string; project?: unknown }>, projects: Map<string, { statuses?: unknown }>): Promise<Map<string, Lane>> {
  if (!issueIds.length) return new Map();
  const ids = issueIds.map(oid);
  const [estimates, logged] = await Promise.all([
    StageEstimate.find({ issue: { $in: ids }, state: 'approved' }).sort({ createdAt: -1 }).lean(),
    WorkLog.aggregate<{ _id: { issue: mongoose.Types.ObjectId; lane: string }; m: number }>([
      { $match: { issue: { $in: ids }, laneId: { $ne: null } } },
      { $group: { _id: { issue: '$issue', lane: '$laneId' }, m: { $sum: '$minutesSpent' } } },
    ]),
  ]);
  const out = new Map<string, Lane>();
  for (const id of issueIds) {
    const own = estimates.filter((e) => String(e.issue) === id);
    const issue = issues.get(id);
    const statuses = (projects.get(String(issue?.project))?.statuses ?? []) as Array<{ name: string; userInLane?: string }>;
    const current = statuses.find((s) => s.name === issue?.status)?.userInLane;
    const pick = own.find((e) => String(e.assigneeId) === userId && e.laneId === current) ?? own.find((e) => String(e.assigneeId) === userId) ?? own.find((e) => !e.assigneeId && e.laneId === current);
    if (pick) out.set(id, { id: pick.laneId, left: pick.minutes - (logged.find((l) => String(l._id.issue) === id && l._id.lane === pick.laneId)?.m ?? 0) });
  }
  return out;
}

/** Issues to put a suggestion on: those in projects where this person may log time. */
export async function searchIssues(p: Person, rawQuery: unknown, projectId: unknown) {
  const { allowed, projects } = await loggable(p);
  const q = String(rawQuery ?? '').trim().slice(0, 100);
  const inProjects = [...allowed].filter((id) => !projectId || id === String(projectId));
  const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const rows = await Issue.find({ project: { $in: inProjects.map(oid) }, ...(q ? { $or: [{ key: rx }, { title: rx }] } : { assignee: oid(p.id) }) })
    .sort({ updatedAt: -1 })
    .limit(15)
    .select('key title project status')
    .lean();
  const lanes = await lanesFor(p.id, rows.map((i) => String(i._id)), new Map(rows.map((i) => [String(i._id), i])), projects);
  return rows.map((i) => ({ id: String(i._id), key: i.key, title: i.title, projectId: String(i.project), projectName: projects.get(String(i.project))?.name ?? null, lane: lanes.get(String(i._id)) ?? null }));
}

export async function setGithubName(p: Person, raw: unknown) {
  const githubName = String(raw ?? '').trim().replace(/^@/, '').slice(0, 100);
  await TimesheetPreference.updateOne({ userId: oid(p.id) }, { $set: { githubName } }, { upsert: true });
  return { githubName };
}

/** Log the entries the person accepted, as ordinary work logs under the project's rights and rules. */
export async function acceptDraft(p: Person, body: Record<string, unknown>) {
  const org = orgOf(p);
  const today = wallClock(new Date(), await companyZone(org)).ymd;
  if (!isDay(body.weekStart)) throw new ApiError(400, 'Say which week: weekStart must be a date such as 2026-12-14');
  const week = weekOf(body.weekStart, today);
  const end = new Date(week.getTime() + 7 * DAY);
  const entries = Array.isArray(body.entries) ? (body.entries as Array<Record<string, unknown>>) : [];
  if (!entries.length) throw new ApiError(400, 'Choose at least one entry to log');
  if (entries.length > 200) throw new ApiError(400, 'Up to 200 entries can be logged at once');
  if (await TimesheetSubmission.exists({ userId: oid(p.id), weekStart: week, status: { $in: ['submitted', 'approved'] } })) throw new ApiError(409, 'This week is already submitted, so time can’t be added to it');

  const results: Array<{ key: string; ok: boolean; message?: string }> = [];
  for (const e of entries) {
    const key = String(e?.key ?? '').slice(0, 120);
    try {
      const minutes = Number(e?.minutes);
      const at = isDay(e?.date) ? new Date(`${e.date}T00:00:00Z`) : null;
      if (!key) throw new ApiError(400, 'This entry has no key');
      if (!at || at < week || at >= end) throw new ApiError(400, 'The day is not in this week');
      if ((e.date as string) > today) throw new ApiError(400, 'That day is still to come');
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new ApiError(400, 'Time must be between 1 minute and 24 hours');
      if (!mongoose.isValidObjectId(e.issueId)) throw new ApiError(400, 'Choose an issue');
      const issue = await Issue.findById(String(e.issueId)).select('project').lean();
      const perms = issue ? await getProjectPermissionsForUser(String(issue.project), p.id, p.permissions, org) : [];
      if (!userHasPermission(perms, CREATE)) throw new ApiError(403, 'You can’t log time on this issue');
      await workLogs.create(String(e.issueId), p.id, minutes, at, String(e.description ?? '').slice(0, 2000), {
        laneId: e.laneId ? String(e.laneId).slice(0, 64) : undefined,
        overrunReason: e.overrunReason ? String(e.overrunReason).slice(0, 2000) : undefined,
        billable: e.billable !== false,
        memberPermissions: perms,
        draftKey: key,
      });
      results.push({ key, ok: true });
    } catch (err) {
      // Logged by an earlier click: nothing more to do.
      if ((err as { code?: number }).code === 11000) results.push({ key, ok: true });
      else if (err instanceof ApiError) results.push({ key, ok: false, message: err.message });
      else throw err;
    }
  }
  return { logged: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}
