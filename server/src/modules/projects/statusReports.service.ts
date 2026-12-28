/**
 * Project status reports (AUT-103): what goes in one, drafting them on a schedule, and telling the customer.
 *
 * A schedule only ever makes drafts. Someone on the project reads each one and publishes it; nothing reaches the
 * customer before that.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import { escapeHtml, sendCustomerEmail, tfCta, tfEmailWrap } from '../../services/email.service';
import { logAudit } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CustomerProjectMapping } from '../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { wallClock, zonedToUtc } from '../hrms/punchTime';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { Sprint } from '../sprints/sprint.model';
import { companyZone } from '../users/exceptions.service';
import { Project } from './project.model';
import { ProjectMember } from './projectMember.model';
import { getClosedStatusNamesFromStatuses } from './statusClassification';
import { brandOf } from '../core/brand';

const riskSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    title: { type: String, required: true, trim: true },
    description: { type: String },
    category: { type: String, trim: true },
    /** 1 (rare) – 5 (almost certain) */
    probability: { type: Number, min: 1, max: 5, default: 3 },
    /** 1 (minor) – 5 (severe) */
    impact: { type: Number, min: 1, max: 5, default: 3 },
    status: { type: String, enum: ['open', 'mitigating', 'closed', 'occurred'], default: 'open', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User' },
    mitigation: { type: String },
    reviewDate: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const ProjectRisk = mongoose.model('ProjectRisk', riskSchema);

const statusReportSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    /** A recap is what a meeting agreed (AUT-108): it says nothing about the project's health. */
    kind: { type: String, enum: ['status', 'recap'], default: 'status' },
    title: { type: String, required: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    health: { type: String, enum: ['green', 'amber', 'red'], default: 'green' },
    summary: { type: String, default: '' },
    accomplishments: { type: String, default: '' },
    nextSteps: { type: String, default: '' },
    risksAndIssues: { type: String, default: '' },
    /** Snapshot numbers at the time of writing. */
    metrics: { type: Schema.Types.Mixed, default: {} },
    /** Visible to the client in the customer portal once published. */
    shareWithCustomer: { type: Boolean, default: false },
    publishedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Drafted on a schedule (AUT-103): the day it was due (YYYY-MM-DD), and when the reminder went out. */
    scheduledFor: { type: String },
    remindedAt: { type: Date },
    /** When the customer was emailed about it; at most once. */
    customerEmailedAt: { type: Date },
  },
  { timestamps: true }
);
// One draft per project per due day, whatever runs at the same time.
statusReportSchema.index({ project: 1, scheduledFor: 1 }, { unique: true, partialFilterExpression: { scheduledFor: { $type: 'string' } } });
export const ProjectStatusReport = mongoose.model('ProjectStatusReport', statusReportSchema);

const scheduleSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, unique: true },
    frequency: { type: String, enum: ['off', 'weekly', 'monthly'], default: 'off', index: true },
    /** 0 = Sunday. */
    weekday: { type: Number, min: 0, max: 6, default: 5 },
    /** 1 to 31; the month's last day when it is shorter. */
    monthDay: { type: Number, min: 1, max: 31, default: 1 },
    shareWithCustomer: { type: Boolean, default: true },
    emailCustomer: { type: Boolean, default: false },
    /** Who is told a draft is ready; empty = the project lead. */
    reminderUserIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    /** The day this timing was chosen (YYYY-MM-DD): earlier due days are never drafted. */
    since: { type: String },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const ProjectReportSchedule = mongoose.model('ProjectReportSchedule', scheduleSchema);

// ── What goes in a report ────────────────────────────────────────────────

/** Issues that are closed now and were closed in the period. A later edit does not make an old one count again. */
async function completedIssues(projectId: string, closed: string[], from: Date, to: Date) {
  const candidates = await Issue.find({ project: projectId, status: { $in: closed }, updatedAt: { $gte: from } }).select('_id').lean();
  if (!candidates.length) return [];
  const within = { $gte: from, $lte: to };
  const ids = await IssueHistory.find({
    issue: { $in: candidates.map((i) => i._id) },
    field: 'status',
    toValue: { $in: closed },
    fromValue: { $nin: closed },
    $or: [{ activityAt: within }, { activityAt: null, createdAt: within }],
  }).distinct('issue');
  return Issue.find({ _id: { $in: ids } }).select('key title').sort({ key: 1 }).lean();
}

export async function metricsFor(projectId: string, from: Date, to: Date) {
  const project = await Project.findById(projectId).select('statuses').lean();
  const closed = getClosedStatusNamesFromStatuses(project?.statuses);
  const [completed, created, open, overdue, activeSprint, risks] = await Promise.all([
    completedIssues(projectId, closed, from, to).then((list) => list.length),
    Issue.countDocuments({ project: projectId, createdAt: { $gte: from, $lte: to } }),
    Issue.countDocuments({ project: projectId, status: { $nin: closed } }),
    Issue.countDocuments({ project: projectId, status: { $nin: closed }, dueDate: { $lt: new Date() } }),
    Sprint.findOne({ project: projectId, status: 'active' }).select('name endDate').lean(),
    ProjectRisk.countDocuments({ project: projectId, status: { $in: ['open', 'mitigating'] } }),
  ]);
  let sprintProgress: number | null = null;
  if (activeSprint) {
    const [total, done] = await Promise.all([
      Issue.countDocuments({ sprint: activeSprint._id }),
      Issue.countDocuments({ sprint: activeSprint._id, status: { $in: closed } }),
    ]);
    sprintProgress = total ? Math.round((done / total) * 100) : 0;
  }
  return { completed, created, open, overdue, openRisks: risks, activeSprint: activeSprint?.name ?? null, sprintProgress };
}

const LISTED = 30;
const listed = (lines: string[]) => [...lines.slice(0, LISTED), ...(lines.length > LISTED ? [`and ${lines.length - LISTED} more`] : [])].join('\n');

/** Everything that can be worked out for a period: numbers, health, done issues and open risks. */
export async function draftContent(projectId: string, from: Date, to: Date) {
  const project = await Project.findById(projectId).select('statuses').lean();
  const [metrics, done, risks] = await Promise.all([
    metricsFor(projectId, from, to),
    completedIssues(projectId, getClosedStatusNamesFromStatuses(project?.statuses), from, to),
    ProjectRisk.find({ project: projectId, status: { $in: ['open', 'mitigating'] } }).select('title probability impact mitigation').lean(),
  ]);
  const health = metrics.overdue > 5 || metrics.openRisks > 3 ? 'red' : metrics.overdue > 0 || metrics.openRisks > 0 ? 'amber' : 'green';
  risks.sort((a, b) => b.probability * b.impact - a.probability * a.impact);
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  return {
    metrics,
    health: health as 'green' | 'amber' | 'red',
    summary: `${count(metrics.completed, 'issue')} completed and ${metrics.created} added in this period. ${metrics.open} still open${metrics.overdue ? `, ${metrics.overdue} overdue` : ''}.${
      metrics.activeSprint ? ` ${metrics.activeSprint} is ${metrics.sprintProgress}% done.` : ''
    }`,
    accomplishments: listed(done.map((i) => `- ${i.key} ${i.title}`)),
    risksAndIssues: listed(risks.map((r) => `- ${r.title}${r.mitigation ? `: ${r.mitigation}` : ''}`)),
  };
}

// ── Schedule ─────────────────────────────────────────────────────────────

type Timing = { frequency?: string | null; weekday?: number | null; monthDay?: number | null };
const asDate = (ymd: string) => new Date(`${ymd}T00:00:00Z`);
const ymdOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => ymdOf(new Date(asDate(ymd).getTime() + n * 86_400_000));

/** The latest due day on or before `today`. */
export function lastDueDay(s: Timing, today: string): string {
  if (s.frequency === 'weekly') return addDays(today, -((asDate(today).getUTCDay() - (s.weekday ?? 5) + 7) % 7));
  const inMonth = (year: number, month: number) => ymdOf(new Date(Date.UTC(year, month, Math.min(s.monthDay ?? 1, new Date(Date.UTC(year, month + 1, 0)).getUTCDate()))));
  const t = asDate(today);
  const due = inMonth(t.getUTCFullYear(), t.getUTCMonth());
  return due <= today ? due : inMonth(t.getUTCFullYear(), t.getUTCMonth() - 1);
}

/** A report due on a day covers from the due day before it up to the day before. */
export const periodOf = (s: Timing, due: string) => ({ start: lastDueDay(s, addDays(due, -1)), end: addDays(due, -1) });

async function projectOf(projectId: string) {
  const project = await Project.findById(projectId).select('name lead taskflowOrganizationId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  return project;
}

export async function getSchedule(projectId: string) {
  const project = await projectOf(projectId);
  const s = (await ProjectReportSchedule.findOne({ project: projectId }).lean()) ?? new ProjectReportSchedule({ project: projectId }).toObject();
  let nextDue: string | null = null;
  if (s.frequency !== 'off') {
    const today = wallClock(new Date(), await companyZone(project.taskflowOrganizationId)).ymd;
    const last = lastDueDay(s, today);
    const waiting = last === today && !(await ProjectStatusReport.exists({ project: projectId, scheduledFor: last }));
    // The next one is at most a month and a bit away.
    if (waiting) nextDue = last;
    else for (let d = addDays(today, 1); !nextDue; d = addDays(d, 1)) if (lastDueDay(s, d) === d) nextDue = d;
  }
  // Who a published, shared report would reach, so nobody publishes to no one without noticing.
  const customerOrgs = await CustomerProjectMapping.countDocuments({ projectId, status: 'active' });
  return {
    frequency: s.frequency, weekday: s.weekday, monthDay: s.monthDay, shareWithCustomer: s.shareWithCustomer, emailCustomer: s.emailCustomer,
    reminderUserIds: (s.reminderUserIds ?? []).map(String), nextDue, customerOrgs,
  };
}

export async function saveSchedule(projectId: string, input: Record<string, unknown>, actorId: string) {
  const project = await projectOf(projectId);
  const before = await ProjectReportSchedule.findOne({ project: projectId }).lean();
  const $set: Record<string, unknown> = { updatedBy: actorId };
  if (input.frequency !== undefined) {
    if (!['off', 'weekly', 'monthly'].includes(String(input.frequency))) throw new ApiError(400, 'Choose off, weekly or monthly');
    $set.frequency = input.frequency;
  }
  for (const [key, min, max, what] of [['weekday', 0, 6, 'Weekday'], ['monthDay', 1, 31, 'Day of the month']] as const) {
    if (input[key] === undefined) continue;
    const n = Number(input[key]);
    if (input[key] === null || input[key] === '' || !Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${what} must be from ${min} to ${max}`);
    $set[key] = n;
  }
  for (const key of ['shareWithCustomer', 'emailCustomer'] as const) if (typeof input[key] === 'boolean') $set[key] = input[key];
  if (input.reminderUserIds !== undefined) {
    const ids = Array.isArray(input.reminderUserIds) ? [...new Set(input.reminderUserIds.map(String))] : [];
    const members = ids.every((i) => mongoose.isValidObjectId(i)) ? await ProjectMember.countDocuments({ project: projectId, user: { $in: ids } }) : -1;
    if (members !== ids.length && !(ids.length === members + 1 && ids.includes(String(project.lead)))) throw new ApiError(400, 'Only people on this project can be reminded');
    $set.reminderUserIds = ids;
  }
  const after = { frequency: 'off', weekday: 5, monthDay: 1, ...before, ...$set } as Timing & { since?: string };
  const timing = (s: Timing | null) => (s && s.frequency !== 'off' ? `${s.frequency}:${s.frequency === 'weekly' ? (s.weekday ?? 5) : (s.monthDay ?? 1)}` : 'off');
  if (timing(after) !== timing(before)) $set.since = wallClock(new Date(), await companyZone(project.taskflowOrganizationId)).ymd;
  await ProjectReportSchedule.updateOne({ project: projectId }, { $set }, { upsert: true });
  logAudit({ userId: actorId, action: 'project.report_schedule.update', resourceType: 'project', resourceId: projectId, projectId, meta: { ...$set, updatedBy: undefined } });
  return getSchedule(projectId);
}

/** People on the list who still work here and are still on the project; nobody left means the lead. */
async function peopleToRemind(project: { _id: unknown; lead?: unknown }, chosen: unknown[]): Promise<string[]> {
  if (chosen.length) {
    const lead = chosen.some((u) => String(u) === String(project.lead)) ? [project.lead] : [];
    const on = await ProjectMember.find({ project: project._id, user: { $in: chosen } }).distinct('user');
    const left = await User.find({ _id: { $in: [...on, ...lead] }, enabled: { $ne: false } }).distinct('_id');
    if (left.length) return left.map(String);
  }
  return project.lead ? [String(project.lead)] : [];
}

/** Scheduled, hourly: draft the reports that are due and say each one is ready. Returns how many were drafted. */
export async function draftScheduledReports(now = new Date()): Promise<number> {
  let drafted = 0;
  for (const s of await ProjectReportSchedule.find({ frequency: { $in: ['weekly', 'monthly'] } }).lean()) {
    try {
      const project = await Project.findOne({ _id: s.project, archived: { $ne: true } }).select('name lead taskflowOrganizationId').lean();
      if (!project) continue;
      const id = String(project._id);
      const zone = await companyZone(project.taskflowOrganizationId);
      // Only the latest due day: after a long stop nobody wants a pile of old drafts.
      const due = lastDueDay(s, wallClock(now, zone).ymd);
      if (s.since && due < s.since) continue;
      if (!(await ProjectStatusReport.exists({ project: id, scheduledFor: due }))) {
        const { start, end } = periodOf(s, due);
        // Someone already wrote one for exactly this period.
        if (await ProjectStatusReport.exists({ project: id, periodStart: asDate(start), periodEnd: asDate(end) })) continue;
        const content = await draftContent(id, zonedToUtc(start, 0, 0, 0, zone), new Date(zonedToUtc(due, 0, 0, 0, zone).getTime() - 1));
        try {
          await ProjectStatusReport.create({ project: id, title: `Status · ${start} to ${end}`, periodStart: asDate(start), periodEnd: asDate(end), ...content, shareWithCustomer: s.shareWithCustomer, scheduledFor: due });
          drafted++;
        } catch (err) {
          if ((err as { code?: number }).code !== 11000) throw err; // another server drafted it first
        }
      }
      // Separate from drafting, so a draft whose reminder was cut off still gets one.
      const report = await ProjectStatusReport.findOneAndUpdate({ project: id, scheduledFor: due, remindedAt: null, publishedAt: null }, { $set: { remindedAt: now } });
      if (!report) continue;
      for (const userId of await peopleToRemind(project, s.reminderUserIds ?? [])) {
        await notifyUser({
          userId,
          eventKey: 'status_report_ready',
          title: `Status report for ${project.name} is ready to review`,
          body: `Covers ${periodOf(s, due).start} to ${periodOf(s, due).end}. Check the health and summary, then publish it${s.shareWithCustomer ? ' to share it with the customer' : ''}.`,
          link: `/projects/${id}/governance?report=${report._id}`,
        }).catch((err) => console.error('[status reports] reminder failed', err));
      }
    } catch (err) {
      // One project's problem must not stop the others.
      console.error(`[status reports] project ${s.project} failed`, err);
    }
  }
  return drafted;
}

// ── Telling the customer ─────────────────────────────────────────────────

/** Email the customer's portal users that a report is out: only once, and only when it is published and shared. */
export async function emailCustomerAbout(reportId: unknown): Promise<number> {
  const report = await ProjectStatusReport.findOne({ _id: reportId, publishedAt: { $ne: null }, shareWithCustomer: true, customerEmailedAt: null }).lean();
  if (!report) return 0;
  const orgs = await CustomerProjectMapping.find({ projectId: report.project, status: 'active' }).distinct('customerOrgId');
  const people = await CustomerUser.find({ customerOrgId: { $in: orgs }, status: 'active' }).select('name email').lean();
  if (!people.length) return 0;
  const claimed = await ProjectStatusReport.updateOne({ _id: report._id, customerEmailedAt: null }, { $set: { customerEmailedAt: new Date() } });
  if (!claimed.modifiedCount) return 0;
  const project = await Project.findById(report.project).select('name taskflowOrganizationId').lean();
  const recap = report.kind === 'recap';
  const p = (text: string) => `<p style="margin:0 0 12px;font-size:14px;white-space:pre-wrap;">${escapeHtml(text)}</p>`;
  for (const person of people) {
    const html = tfEmailWrap(`${p(`Hi ${person.name},`)}${p(recap ? `Here is the recap of our meeting about ${project?.name ?? 'your project'}: ${report.title}` : `A new status report for ${project?.name ?? 'your project'} is ready: ${report.title}`)}${report.summary ? p(report.summary) : ''}${tfCta(`${env.appUrl.replace(/\/$/, '')}/portal/status-reports`, recap ? 'Open in the portal' : 'Read the report')}`);
    await sendCustomerEmail(person.email, recap ? report.title : `Status report: ${project?.name ?? report.title}`, html, undefined, await brandOf((project as { taskflowOrganizationId?: unknown } | null)?.taskflowOrganizationId)).catch((err) => console.error('[status reports] customer email failed', err));
  }
  return people.length;
}
