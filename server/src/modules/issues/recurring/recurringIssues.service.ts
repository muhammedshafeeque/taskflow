import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { Project } from '../../projects/project.model';
import { withTypeDefaults } from '../templates/projectTypeDefaults';
import { ProjectMember } from '../../projects/projectMember.model';
import { Issue } from '../issue.model';
import { applyTemplate } from '../templates/issueTemplates.service';
import { RecurringIssue, type IRecurringIssue } from './recurringIssue.model';
import { dayString, localDay, nextOccurrence, ruleProblem, type RecurrenceRule } from './recurrenceSchedule';

/** Recurring issues (AUT-129): a series makes an issue each time its rule fires, linked to the series. */

const DAY = 86_400_000;

export interface RecurringInput {
  fields?: IRecurringIssue['fields'];
  dueOffsetDays?: number | null;
  rule?: RecurrenceRule;
  startDate?: string;
  endDate?: string | null;
}

const parseDay = (s: string) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime())) throw new ApiError(400, 'Dates must be YYYY-MM-DD');
  return d;
};

/** The next run strictly after `after`, or null once past the end day. */
export function computeNext(series: Pick<IRecurringIssue, 'rule' | 'startDay' | 'endDay'>, after: number): Date | null {
  const at = nextOccurrence(series.rule, new Date(series.startDay).getTime(), after);
  if (at == null) return null;
  if (series.endDay && localDay(at, series.rule.timeZone || 'UTC') > new Date(series.endDay).getTime()) return null;
  return new Date(at);
}

function upcoming(series: Pick<IRecurringIssue, 'rule' | 'startDay' | 'endDay' | 'nextRunAt' | 'status'>, n = 3): string[] {
  if (series.status !== 'active' || !series.nextRunAt) return [];
  const out = [new Date(series.nextRunAt)];
  while (out.length < n) {
    const next = computeNext(series, out[out.length - 1].getTime());
    if (!next) break;
    out.push(next);
  }
  return out.map((d) => d.toISOString());
}

async function checkFields(projectId: string, fields: IRecurringIssue['fields']) {
  if (!fields?.title?.trim()) throw new ApiError(400, 'Give the issue a title');
  const found = await Project.findById(projectId).select('issueTypes priorities').lean();
  if (!found) throw new ApiError(404, 'Project not found');
  const project = withTypeDefaults(found);
  if (fields.type && (project.issueTypes ?? []).length && !(project.issueTypes ?? []).some((t) => t.name === fields.type)) throw new ApiError(400, 'Unknown issue type');
  if (fields.priority && (project.priorities ?? []).length && !(project.priorities ?? []).some((p) => p.name === fields.priority)) throw new ApiError(400, 'Unknown priority');
  if (fields.assignee) {
    if (!mongoose.Types.ObjectId.isValid(fields.assignee) || !(await ProjectMember.exists({ project: projectId, user: fields.assignee }))) {
      throw new ApiError(400, 'The assignee must be a member of the project');
    }
  }
  if (fields.parent && !(await Issue.exists({ _id: fields.parent, project: projectId }))) throw new ApiError(400, 'The parent must be an issue of this project');
}

function view(s: IRecurringIssue | Record<string, unknown>) {
  const r = s as IRecurringIssue;
  return {
    ...(s as Record<string, unknown>),
    startDate: dayString(new Date(r.startDay).getTime()),
    endDate: r.endDay ? dayString(new Date(r.endDay).getTime()) : null,
    upcoming: upcoming(r),
    history: [...(r.history ?? [])].reverse().slice(0, 50),
  };
}

export async function listSeries(projectId: string) {
  const rows = await RecurringIssue.find({ project: projectId }).sort({ status: 1, nextRunAt: 1 }).populate('createdBy', 'name').populate('history.by', 'name').lean();
  return rows.map((r) => view(r as unknown as IRecurringIssue));
}

export async function createSeries(projectId: string, input: RecurringInput, userId: string, now = new Date()) {
  if (!input.rule) throw new ApiError(400, 'Choose how often it repeats');
  const problem = ruleProblem(input.rule);
  if (problem) throw new ApiError(400, problem);
  await checkFields(projectId, input.fields!);
  const tz = input.rule.timeZone || 'UTC';
  const startDay = input.startDate ? parseDay(input.startDate) : new Date(localDay(now.getTime(), tz));
  const endDay = input.endDate ? parseDay(input.endDate) : null;
  if (endDay && endDay < startDay) throw new ApiError(400, 'The end date must be after the start date');
  const base = { rule: { ...input.rule, timeZone: tz }, startDay, endDay };
  const nextRunAt = computeNext(base, now.getTime() - 1);
  if (!nextRunAt) throw new ApiError(400, 'This schedule never runs between the start and end dates');
  const doc = await RecurringIssue.create({
    ...base,
    project: projectId,
    fields: { ...input.fields, title: input.fields!.title.trim() },
    dueOffsetDays: input.dueOffsetDays ?? null,
    status: 'active',
    nextRunAt,
    createdBy: userId,
    history: [{ at: now, by: userId, action: 'created' }],
  });
  logAudit({ userId, action: 'recurring_issue.created', resourceType: 'recurring_issue', resourceId: String(doc._id), projectId, meta: { title: doc.fields.title, rule: doc.rule } });
  return view(doc.toObject());
}

export async function updateSeries(projectId: string, id: string, input: RecurringInput, userId: string, now = new Date()) {
  const s = await RecurringIssue.findOne({ _id: id, project: projectId });
  if (!s) throw new ApiError(404, 'Recurring issue not found');
  if (s.status === 'stopped') throw new ApiError(409, 'This series is stopped');
  if (input.fields) {
    await checkFields(projectId, input.fields);
    s.fields = { ...input.fields, title: input.fields.title.trim() };
    s.markModified('fields');
  }
  if (input.dueOffsetDays !== undefined) s.dueOffsetDays = input.dueOffsetDays;
  if (input.rule) {
    const problem = ruleProblem(input.rule);
    if (problem) throw new ApiError(400, problem);
    s.rule = { ...input.rule, timeZone: input.rule.timeZone || 'UTC' };
    s.markModified('rule');
  }
  if (input.startDate) s.startDay = parseDay(input.startDate);
  if (input.endDate !== undefined) s.endDay = input.endDate ? parseDay(input.endDate) : null;
  if (s.endDay && s.endDay < s.startDay) throw new ApiError(400, 'The end date must be after the start date');
  if (s.status === 'active' || s.status === 'ended') {
    s.nextRunAt = computeNext(s, now.getTime() - 1);
    s.status = s.nextRunAt ? 'active' : 'ended';
  }
  s.history.push({ at: now, by: new mongoose.Types.ObjectId(userId), action: 'updated' });
  await s.save();
  return view(s.toObject());
}

export async function setSeriesState(projectId: string, id: string, action: 'pause' | 'resume' | 'stop', userId: string, note?: string, now = new Date()) {
  const s = await RecurringIssue.findOne({ _id: id, project: projectId });
  if (!s) throw new ApiError(404, 'Recurring issue not found');
  if (s.status === 'stopped') throw new ApiError(409, 'This series is stopped');
  if (action === 'pause') {
    if (s.status !== 'active') throw new ApiError(409, 'Only an active series can be paused');
    s.status = 'paused';
  } else if (action === 'resume') {
    if (s.status !== 'paused') throw new ApiError(409, 'Only a paused series can be resumed');
    // Runs missed while paused are not made afterwards.
    s.nextRunAt = computeNext(s, now.getTime());
    s.status = s.nextRunAt ? 'active' : 'ended';
  } else {
    s.status = 'stopped';
    s.nextRunAt = null;
  }
  const past = { pause: 'paused', resume: 'resumed', stop: 'stopped' }[action];
  s.history.push({ at: now, by: new mongoose.Types.ObjectId(userId), action: past, ...(note?.trim() ? { note: note.trim().slice(0, 500) } : {}) });
  await s.save();
  logAudit({ userId, action: `recurring_issue.${past}`, resourceType: 'recurring_issue', resourceId: id, projectId, meta: { title: s.fields.title, note } });
  return view(s.toObject());
}

/** Makes the issues that are due. Each series makes one issue per run; runs missed while the server was down are skipped. */
export async function runDueSeries(now = new Date()): Promise<number> {
  const { create } = await import('../issues.service');
  const due = await RecurringIssue.find({ status: 'active', nextRunAt: { $lte: now } }).limit(200).lean();
  let made = 0;
  for (const s of due) {
    const runAt = new Date(s.nextRunAt!);
    const next = computeNext(s as unknown as IRecurringIssue, Math.max(runAt.getTime(), now.getTime()));
    // Claim the run first, so two servers never make the same issue.
    const claimed = await RecurringIssue.updateOne(
      { _id: s._id, status: 'active', nextRunAt: runAt },
      { $set: { nextRunAt: next, lastRunAt: now, ...(next ? {} : { status: 'ended' }) } }
    );
    if (!claimed.modifiedCount) continue;
    const log = (entry: Record<string, unknown>) => RecurringIssue.updateOne({ _id: s._id }, { $push: { history: { $each: [{ at: now, by: null, ...entry }], $slice: -500 } } });
    const project = await Project.findById(s.project).select('archived').lean();
    const member = await ProjectMember.exists({ project: s.project, user: s.createdBy });
    if (!project || project.archived || !member) {
      await RecurringIssue.updateOne({ _id: s._id }, { $set: { status: 'paused' } });
      await log({ action: 'paused', note: !project || project.archived ? 'The project is archived' : 'The person who set it up is no longer in the project' });
      continue;
    }
    const tz = s.rule.timeZone || 'UTC';
    const day = localDay(runAt.getTime(), tz);
    const f = s.fields;
    try {
      const filled = await applyTemplate(
        {
          project: String(s.project),
          title: f.title.replace(/\{date\}/g, dayString(day)),
          description: f.description,
          type: f.type,
          priority: f.priority,
          labels: f.labels,
          checklist: f.checklist?.map((text) => ({ id: randomUUID(), text, done: false })),
          storyPoints: f.storyPoints ?? undefined,
          timeEstimateMinutes: f.timeEstimateMinutes ?? undefined,
          customFieldValues: f.customFieldValues,
        },
        f.template ?? undefined
      );
      const { templateId: _t, ...body } = filled;
      const issue = (await create(
        {
          ...body,
          assignee: f.assignee ?? undefined,
          parent: f.parent ?? undefined,
          dueDate: s.dueOffsetDays != null ? dayString(day + s.dueOffsetDays * DAY) : undefined,
        } as Parameters<typeof create>[0],
        String(s.createdBy)
      )) as { _id: unknown; key?: string };
      await Issue.updateOne({ _id: issue._id }, { $set: { recurrence: s._id } });
      await RecurringIssue.updateOne({ _id: s._id }, { $inc: { createdCount: 1 } });
      const skipped = runAt.getTime() < now.getTime() - DAY ? ' (runs missed while the server was down were skipped)' : '';
      await log({ action: 'issue_created', issueKey: issue.key, ...(skipped ? { note: skipped.trim() } : {}) });
      if (!next) await log({ action: 'ended', note: 'No more runs before the end date' });
      made += 1;
    } catch (err) {
      await log({ action: 'failed', note: (err as Error).message?.slice(0, 300) });
    }
  }
  return made;
}
