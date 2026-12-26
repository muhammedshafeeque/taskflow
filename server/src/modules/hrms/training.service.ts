/**
 * Training records (AUT-64). HR defines trainings (course, provider, mandatory or optional, valid for N months) and
 * assigns them to everyone, teams, levels, departments or people. People see theirs on Me and complete them with a
 * certificate; HR can record a completion or take one back. Status and expiry are worked out per person, reminders
 * go out before something is due or expires, and HR and managers see who is missing mandatory training.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { claimReminder } from '../reminders/reminderLog.model';
import { logAudit } from '../auditLogs/logAudit';
import { saveUpload } from '../uploads/files.service';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsTraining, HrmsTrainingAssignee, HrmsTrainingCompletion, type IHrmsTraining, type IHrmsTrainingCompletion } from './models/hrmsTraining.model';
import { getHrSettings } from './policy.service';
import { managerUserIdOf } from './managers';
import { attendanceDay, localToday } from './attendanceDay';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';
import { MISSING, completionExpiry, coversEmployee, dueOnFor, trainingStatus, type TrainingStatus } from './training';

type Oid = mongoose.Types.ObjectId;
export type Viewer = { id: string; permissions: string[] };
export type UploadedFile = { buffer: Buffer; originalName: string; mimeType: string };
type Person = { _id: Oid; name: string; employeeCode?: string; userId?: Oid | null; joinedDate?: Date | null; level?: string | null; department?: string | null; managerId?: Oid | null };

const T = TASK_FLOW_PERMISSIONS.TASKFLOW.HR.TRAINING;
const PERSON = '_id name employeeCode userId joinedDate level department managerId';
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const text = (v: unknown, max: number) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max));
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

function rights(permissions: string[]) {
  const manage = userHasPermission(permissions, T.MANAGE);
  return { read: manage || userHasPermission(permissions, T.READ), manage };
}
function assertRight(permissions: string[], need: 'read' | 'manage') {
  if (!rights(permissions)[need]) throw new ApiError(403, need === 'manage' ? 'You cannot change trainings' : 'You cannot see training records');
}

async function remindDays(orgOid: Oid) {
  return ((await HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('trainingReminderDays').lean()) as { trainingReminderDays?: number } | null)?.trainingReminderDays ?? 14;
}

const tell = (userId: unknown, title: string, body: string, link: string, meta: Record<string, unknown>) =>
  userId ? notifyUser({ userId: String(userId), eventKey: 'hr_training', title, body, link, metadata: meta }).catch((err) => console.error('training notification failed', err)) : Promise.resolve();

// ── Audience ──────────────────────────────────────────────────────────────────

async function teamUserIds(orgOid: Oid, teamIds: Oid[]): Promise<Set<string>> {
  if (!teamIds.length) return new Set();
  const teams = await ResourceTeam.find({ _id: { $in: teamIds }, taskflowOrganizationId: orgOid }).select('memberIds leadId').lean();
  return new Set(teams.flatMap((t) => [...(t.memberIds ?? []), ...(t.leadId ? [t.leadId] : [])]).map(String));
}

/** Current people a training covers. */
async function audienceOf(t: Pick<IHrmsTraining, 'taskflowOrganizationId' | 'everyone' | 'teamIds' | 'levels' | 'departments' | 'employeeIds'>): Promise<Person[]> {
  const base = { taskflowOrganizationId: t.taskflowOrganizationId, status: { $ne: 'terminated' }, archivedAt: null };
  if (t.everyone) return HrmsEmployee.find(base).select(PERSON).sort({ name: 1 }).lean() as Promise<Person[]>;
  const ci = (list: string[]) => list.map((x) => new RegExp(`^${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'));
  const or: Record<string, unknown>[] = [];
  if (t.employeeIds?.length) or.push({ _id: { $in: t.employeeIds } });
  if (t.levels?.length) or.push({ level: { $in: ci(t.levels) } });
  if (t.departments?.length) or.push({ department: { $in: ci(t.departments) } });
  const members = await teamUserIds(t.taskflowOrganizationId, t.teamIds ?? []);
  if (members.size) or.push({ userId: { $in: [...members].map(oid) } });
  if (!or.length) return [];
  return HrmsEmployee.find({ ...base, $or: or }).select(PERSON).sort({ name: 1 }).lean() as Promise<Person[]>;
}

/**
 * Notes when the training first reached each person (their due date counts from then) and tells the people it has
 * just reached. Returns since-dates for everyone given.
 */
async function syncAssignees(t: IHrmsTraining, people: Person[], actorId?: string): Promise<Map<string, Date>> {
  if (!people.length) return new Map();
  const now = new Date();
  const result = await HrmsTrainingAssignee.bulkWrite(
    people.map((p) => ({ updateOne: { filter: { trainingId: t._id, employeeId: p._id }, update: { $setOnInsert: { since: now } }, upsert: true } })),
    { ordered: false }
  );
  const added = new Set(Object.values(result.upsertedIds ?? {}).map(String));
  const rows = await HrmsTrainingAssignee.find({ trainingId: t._id, employeeId: { $in: people.map((p) => p._id) } }).lean();
  const since = new Map(rows.map((r) => [String(r.employeeId), r.since]));
  if (t.active && added.size) {
    const fresh = rows.filter((r) => added.has(String(r._id)));
    const byId = new Map(people.map((p) => [String(p._id), p]));
    await Promise.all(
      fresh.map((r) => {
        const p = byId.get(String(r.employeeId));
        if (!p?.userId || String(p.userId) === actorId) return Promise.resolve();
        const due = dueOnFor(r.since, p.joinedDate, t.dueDays);
        return tell(p.userId, `${t.mandatory ? 'Mandatory training' : 'Training'} for you: ${t.title}`, `Complete it by ${iso(due)}${t.provider ? ` (${t.provider})` : ''}.`, '/me?tab=training', {
          trainingId: String(t._id),
        });
      })
    );
  }
  return since;
}

/** The latest completion (not taken back) per training and person. */
async function latestCompletions(trainingIds: Oid[], employeeIds: Oid[]) {
  const rows = await HrmsTrainingCompletion.find({ trainingId: { $in: trainingIds }, employeeId: { $in: employeeIds }, removedAt: null }).sort({ completedOn: -1, createdAt: -1 }).lean();
  const latest = new Map<string, IHrmsTrainingCompletion>();
  for (const r of rows) {
    const k = `${r.trainingId}:${r.employeeId}`;
    if (!latest.has(k)) latest.set(k, r as IHrmsTrainingCompletion);
  }
  return latest;
}

const completionView = (c: IHrmsTrainingCompletion | undefined) =>
  c ? { _id: c._id, completedOn: c.completedOn, expiresOn: c.expiresOn, certificate: c.certificate ? { originalName: c.certificate.originalName, size: c.certificate.size } : null, note: c.note } : null;

/** Where each person stands on a training. */
async function statusRows(t: IHrmsTraining, people: Person[], today: Date, days: number, actorId?: string) {
  const since = await syncAssignees(t, people, actorId);
  const latest = await latestCompletions([t._id], people.map((p) => p._id));
  return people.map((p) => {
    const c = latest.get(`${t._id}:${p._id}`);
    const dueOn = dueOnFor(since.get(String(p._id)) ?? new Date(), p.joinedDate, t.dueDays);
    const s = trainingStatus({ latest: c, dueOn }, today, days);
    return { person: p, status: s.status, date: s.date, daysLeft: s.daysLeft, dueOn, completion: c };
  });
}

function trainingView(t: IHrmsTraining) {
  return {
    _id: t._id,
    title: t.title,
    provider: t.provider,
    description: t.description,
    link: t.link,
    mandatory: t.mandatory,
    validMonths: t.validMonths,
    dueDays: t.dueDays,
    certificateRequired: t.certificateRequired,
    everyone: t.everyone,
    teamIds: t.teamIds,
    levels: t.levels,
    departments: t.departments,
    employeeIds: t.employeeIds,
    active: t.active,
    createdAt: t.createdAt,
  };
}

async function trainingIn(orgOid: Oid, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Training not found');
  const t = await HrmsTraining.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!t) throw new ApiError(404, 'Training not found');
  return t;
}

// ── HR: define and assign ────────────────────────────────────────────────────

/** Who a training can be assigned to: teams, levels, departments and people. */
export async function trainingAudienceOptions(workspaceId: string | null | undefined, permissions: string[]) {
  assertRight(permissions, 'read');
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const [teams, departments, employees, settings] = await Promise.all([
    ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name').sort({ name: 1 }).lean(),
    HrmsEmployee.distinct('department', { taskflowOrganizationId: orgOid, archivedAt: null, department: { $nin: [null, ''] } }),
    HrmsEmployee.find({ taskflowOrganizationId: orgOid, status: { $ne: 'terminated' }, archivedAt: null }).select('name employeeCode').sort({ name: 1 }).lean(),
    getHrSettings(orgId),
  ]);
  return {
    teams: teams.map((t) => ({ _id: String(t._id), name: t.name })),
    levels: ((settings as { levels?: string[] }).levels ?? []) as string[],
    departments: (departments as string[]).sort(),
    employees: employees.map((e) => ({ _id: String(e._id), name: e.name, employeeCode: e.employeeCode })),
  };
}

function cleanTraining(input: Record<string, unknown>, partial: boolean) {
  const out: Partial<IHrmsTraining> = {};
  if (!partial || input.title !== undefined) {
    const title = text(input.title, 160);
    if (!title) throw new ApiError(400, 'Give the training a name');
    out.title = title;
  }
  if (input.provider !== undefined) out.provider = text(input.provider, 120);
  if (input.description !== undefined) out.description = text(input.description, 4000);
  if (input.link !== undefined) {
    const link = text(input.link, 500);
    if (link && !/^https?:\/\//i.test(link)) throw new ApiError(400, 'The link must start with http:// or https://');
    out.link = link;
  }
  const int = (key: 'validMonths' | 'dueDays', max: number, label: string) => {
    if (input[key] === undefined || input[key] === '') return;
    const n = Number(input[key]);
    if (!Number.isInteger(n) || n < 0 || n > max) throw new ApiError(400, `${label} must be a whole number from 0 to ${max}`);
    out[key] = n;
  };
  int('validMonths', 120, 'Valid for (months)');
  int('dueDays', 365, 'Days to complete');
  for (const k of ['mandatory', 'certificateRequired', 'everyone', 'active'] as const) if (input[k] !== undefined) out[k] = Boolean(input[k]);
  const ids = (v: unknown, what: string) => {
    if (!Array.isArray(v)) throw new ApiError(400, `${what} must be a list`);
    const list = [...new Set(v.map(String))];
    if (list.some((x) => !mongoose.isValidObjectId(x))) throw new ApiError(400, `${what} contains an invalid id`);
    return list.map(oid);
  };
  const names = (v: unknown, what: string) => {
    if (!Array.isArray(v)) throw new ApiError(400, `${what} must be a list`);
    return [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, 50);
  };
  if (input.teamIds !== undefined) out.teamIds = ids(input.teamIds, 'Teams');
  if (input.employeeIds !== undefined) out.employeeIds = ids(input.employeeIds, 'People');
  if (input.levels !== undefined) out.levels = names(input.levels, 'Levels');
  if (input.departments !== undefined) out.departments = names(input.departments, 'Departments');
  return out;
}

async function assertAudienceExists(orgOid: Oid, t: Partial<IHrmsTraining>) {
  if (t.teamIds?.length && (await ResourceTeam.countDocuments({ _id: { $in: t.teamIds }, taskflowOrganizationId: orgOid })) !== t.teamIds.length) {
    throw new ApiError(400, 'One of the teams was not found');
  }
  if (t.employeeIds?.length && (await HrmsEmployee.countDocuments({ _id: { $in: t.employeeIds }, taskflowOrganizationId: orgOid })) !== t.employeeIds.length) {
    throw new ApiError(400, 'One of the people was not found');
  }
}

/** Create or change a training. Everyone it newly reaches is told, with their due date. */
export async function saveTraining(workspaceId: string | null | undefined, id: string | null, input: Record<string, unknown>, viewer: Viewer) {
  assertRight(viewer.permissions, 'manage');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const fields = cleanTraining(input, Boolean(id));
  await assertAudienceExists(orgOid, fields);
  const t = id ? await trainingIn(orgOid, id) : new HrmsTraining({ taskflowOrganizationId: orgOid, createdBy: viewer.id });
  Object.assign(t, fields);
  if (t.active && !t.everyone && !t.teamIds.length && !t.employeeIds.length && !t.levels.length && !t.departments.length) {
    throw new ApiError(400, 'Choose who takes it: everyone, teams, levels, departments or people');
  }
  await t.save();
  logAudit({ userId: viewer.id, action: id ? 'hr.training.update' : 'hr.training.create', resourceType: 'training', resourceId: String(t._id), meta: { changed: Object.keys(fields) } });
  if (t.active) await syncAssignees(t, await audienceOf(t), viewer.id);
  return trainingView(t.toObject() as IHrmsTraining);
}

/** Give one person a training on top of whoever it already covers (AUT-105). Nothing changes if it covers them. */
export async function assignTraining(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, viewer: Viewer, reach: Reach) {
  assertRight(viewer.permissions, 'manage');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const t = await trainingIn(orgOid, id);
  if (!t.active) throw new ApiError(409, `${t.title} is not in use any more`);
  const employeeId = String(input.employeeId ?? '');
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(400, 'Choose who takes it');
  assertReaches(reach, employeeId);
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid, status: { $ne: 'terminated' }, archivedAt: null }).select(PERSON).lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  if (!(await audienceOf(t)).some((p) => String(p._id) === employeeId)) {
    await HrmsTraining.updateOne({ _id: t._id }, { $addToSet: { employeeIds: oid(employeeId) } });
    logAudit({ userId: viewer.id, action: 'hr.training.assign', resourceType: 'employee', resourceId: employeeId, meta: { trainingId: String(t._id) } });
  }
  await syncAssignees(t, [e as Person], viewer.id);
  return { _id: t._id, title: t.title };
}

/** Trainings with, inside the viewer's HR reach, how many people have it, have done it, and are missing it. */
export async function listTrainings(workspaceId: string | null | undefined, viewer: Viewer, reach: Reach, now = new Date()) {
  assertRight(viewer.permissions, 'read');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const today = localToday(now);
  const days = await remindDays(orgOid);
  const trainings = await HrmsTraining.find({ taskflowOrganizationId: orgOid }).sort({ active: -1, mandatory: -1, title: 1 }).lean();
  const out = [];
  for (const t of trainings as IHrmsTraining[]) {
    if (!t.active) {
      out.push({ ...trainingView(t), counts: null });
      continue;
    }
    const rows = (await statusRows(t, (await audienceOf(t)).filter((p) => reaches(reach, p._id)), today, days, viewer.id)).map((r) => r.status);
    out.push({
      ...trainingView(t),
      counts: { assigned: rows.length, done: rows.filter((s) => s === 'done' || s === 'expiring').length, missing: rows.filter((s) => MISSING.includes(s)).length, overdue: rows.filter((s) => s === 'overdue' || s === 'expired').length },
    });
  }
  return { trainings: out, canManage: rights(viewer.permissions).manage };
}

/** One training: everyone it covers (in reach) and where they stand. */
export async function getTraining(workspaceId: string | null | undefined, id: string, viewer: Viewer, reach: Reach, now = new Date()) {
  assertRight(viewer.permissions, 'read');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const t = (await trainingIn(orgOid, id)).toObject() as IHrmsTraining;
  const today = localToday(now);
  const people = t.active ? (await audienceOf(t)).filter((p) => reaches(reach, p._id)) : [];
  const rows = await statusRows(t, people, today, await remindDays(orgOid), viewer.id);
  const order: TrainingStatus[] = ['expired', 'overdue', 'due_soon', 'expiring', 'to_do', 'done'];
  return {
    training: trainingView(t),
    people: rows
      .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.person.name.localeCompare(b.person.name))
      .map((r) => ({ employee: { _id: r.person._id, name: r.person.name, employeeCode: r.person.employeeCode, hasAccount: Boolean(r.person.userId) }, status: r.status, dueOn: r.dueOn, date: r.date, daysLeft: r.daysLeft, completion: completionView(r.completion) })),
    canManage: rights(viewer.permissions).manage,
  };
}

async function storeCertificate(file: UploadedFile | undefined) {
  if (!file?.buffer?.length) return null;
  const saved = await saveUpload(file);
  return { key: saved.key, originalName: saved.originalName, mimeType: saved.mimeType, size: saved.size };
}

function completedDay(v: unknown) {
  const d = v === undefined || v === null || v === '' ? localToday() : attendanceDay(v as string);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, 'Completed on is not a valid date');
  if (d.getTime() > localToday().getTime()) throw new ApiError(400, 'A training cannot be completed in the future');
  return d;
}

async function createCompletion(t: IHrmsTraining, employee: Person, input: Record<string, unknown>, file: UploadedFile | undefined, by: string) {
  const certificate = await storeCertificate(file);
  if (t.certificateRequired && !certificate) throw new ApiError(400, 'Attach the certificate: this training needs one');
  const completedOn = completedDay(input.completedOn);
  const c = await HrmsTrainingCompletion.create({
    taskflowOrganizationId: t.taskflowOrganizationId,
    trainingId: t._id,
    employeeId: employee._id,
    completedOn,
    expiresOn: completionExpiry(completedOn, t.validMonths),
    certificate,
    note: text(input.note, 500),
    recordedBy: by,
  });
  logAudit({ userId: by, action: 'hr.training.complete', resourceType: 'employee', resourceId: String(employee._id), meta: { trainingId: String(t._id), completionId: String(c._id), completedOn: iso(completedOn) } });
  // A survey after the training, when HR set one up (AUT-190).
  void (await import('./surveys.service')).onTrainingCompleted(t.taskflowOrganizationId as mongoose.Types.ObjectId, employee._id, t._id).catch(() => undefined);
  return c;
}

/** HR records that someone completed a training (e.g. a classroom session), with the certificate if any. */
export async function recordCompletion(workspaceId: string | null | undefined, trainingId: string, input: Record<string, unknown>, file: UploadedFile | undefined, viewer: Viewer, reach: Reach) {
  assertRight(viewer.permissions, 'manage');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const t = (await trainingIn(orgOid, trainingId)).toObject() as IHrmsTraining;
  const employeeId = String(input.employeeId ?? '');
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(400, 'Choose who completed it');
  assertReaches(reach, employeeId);
  const e = (await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select(PERSON).lean()) as Person | null;
  if (!e) throw new ApiError(404, 'Employee not found');
  return completionView(await createCompletion(t, e, input, file, viewer.id));
}

/** HR takes a completion back (wrong certificate, not really done); the person is told why. */
export async function removeCompletion(workspaceId: string | null | undefined, completionId: string, input: { reason?: unknown }, viewer: Viewer, reach: Reach) {
  assertRight(viewer.permissions, 'manage');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(completionId)) throw new ApiError(404, 'Completion not found');
  const c = await HrmsTrainingCompletion.findOne({ _id: completionId, taskflowOrganizationId: orgOid, removedAt: null });
  if (!c || !reaches(reach, c.employeeId)) throw new ApiError(404, 'Completion not found');
  const reason = text(input.reason, 500);
  if (!reason) throw new ApiError(400, 'Say why the completion is taken back');
  Object.assign(c, { removedAt: new Date(), removedBy: viewer.id, removedReason: reason });
  await c.save();
  logAudit({ userId: viewer.id, action: 'hr.training.completion_removed', resourceType: 'employee', resourceId: String(c.employeeId), meta: { trainingId: String(c.trainingId), completionId, reason } });
  const [t, e] = await Promise.all([HrmsTraining.findById(c.trainingId).select('title').lean(), HrmsEmployee.findById(c.employeeId).select('userId').lean()]);
  await tell(e?.userId, `Your ${t?.title ?? 'training'} completion was not accepted`, reason, '/me?tab=training', { trainingId: String(c.trainingId) });
  return { removed: true };
}

export async function certificateFile(workspaceId: string | null | undefined, completionId: string, viewer: Viewer, reach: Reach) {
  assertRight(viewer.permissions, 'read');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(completionId)) throw new ApiError(404, 'Certificate not found');
  const c = await HrmsTrainingCompletion.findOne({ _id: completionId, taskflowOrganizationId: orgOid }).lean();
  if (!c?.certificate || !reaches(reach, c.employeeId)) throw new ApiError(404, 'Certificate not found');
  return { key: c.certificate.key, name: c.certificate.originalName };
}

// ── Who is missing mandatory training ───────────────────────────────────────

/** People (in reach, optionally one team or department) against every active mandatory training. */
export async function mandatoryMatrix(
  workspaceId: string | null | undefined,
  query: { teamId?: string; department?: string; missingOnly?: string },
  viewer: Viewer,
  reach: Reach,
  now = new Date()
) {
  assertRight(viewer.permissions, 'read');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, status: { $ne: 'terminated' }, archivedAt: null, ...employeeFilter(reach) };
  if (query.department) filter.department = query.department;
  if (query.teamId && mongoose.isValidObjectId(query.teamId)) filter.userId = { $in: [...(await teamUserIds(orgOid, [oid(query.teamId)]))].map(oid) };
  const people = (await HrmsEmployee.find(filter).select(PERSON).sort({ name: 1 }).lean()) as Person[];
  return gapsFor(orgOid, people, query.missingOnly !== 'false', now, viewer.id);
}

async function gapsFor(orgOid: Oid, people: Person[], missingOnly: boolean, now: Date, actorId?: string) {
  const today = localToday(now);
  const days = await remindDays(orgOid);
  const trainings = (await HrmsTraining.find({ taskflowOrganizationId: orgOid, active: true, mandatory: true }).sort({ title: 1 }).lean()) as IHrmsTraining[];
  const cells = new Map<string, Record<string, { status: TrainingStatus; date: Date | null }>>();
  for (const t of trainings) {
    const members = await teamUserIds(orgOid, t.teamIds ?? []);
    const covered = people.filter((p) => coversEmployee(t, p, members));
    for (const r of await statusRows(t, covered, today, days, actorId)) {
      const k = String(r.person._id);
      cells.set(k, { ...(cells.get(k) ?? {}), [String(t._id)]: { status: r.status, date: r.date } });
    }
  }
  const rows = people.map((p) => {
    const c = cells.get(String(p._id)) ?? {};
    return { employee: { _id: p._id, name: p.name, employeeCode: p.employeeCode }, cells: c, missing: Object.values(c).filter((x) => MISSING.includes(x.status)).length };
  });
  return { trainings: trainings.map((t) => ({ _id: t._id, title: t.title, validMonths: t.validMonths })), rows: missingOnly ? rows.filter((r) => r.missing > 0) : rows };
}

/** My team on Me: direct reports missing a mandatory training. */
export async function teamTrainingGaps(workspaceId: string | null | undefined, reportIds: Oid[], now = new Date()) {
  if (!reportIds.length) return { trainings: [], rows: [] };
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const people = (await HrmsEmployee.find({ _id: { $in: reportIds }, status: { $ne: 'terminated' }, archivedAt: null }).select(PERSON).sort({ name: 1 }).lean()) as Person[];
  return gapsFor(orgOid, people, true, now);
}

// ── The employee (Me) ───────────────────────────────────────────────────────

/** Trainings assigned to me with where I stand, plus optional ones I have completed that are no longer assigned. */
export async function myTrainings(workspaceId: string | null | undefined, employee: { _id: unknown }, now = new Date()) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const me = (await HrmsEmployee.findById(employee._id).select(PERSON).lean()) as Person;
  const today = localToday(now);
  const days = await remindDays(orgOid);
  const trainings = (await HrmsTraining.find({ taskflowOrganizationId: orgOid, active: true }).sort({ mandatory: -1, title: 1 }).lean()) as IHrmsTraining[];
  const out = [];
  for (const t of trainings) {
    if (!coversEmployee(t, me, await teamUserIds(orgOid, t.teamIds ?? []))) continue;
    const [r] = await statusRows(t, [me], today, days);
    out.push({ training: trainingView(t), status: r.status, dueOn: r.dueOn, date: r.date, daysLeft: r.daysLeft, completion: completionView(r.completion) });
  }
  const history = await HrmsTrainingCompletion.find({ employeeId: me._id, removedAt: null }).sort({ completedOn: -1 }).lean();
  const titles = new Map((await HrmsTraining.find({ _id: { $in: history.map((h) => h.trainingId) } }).select('title provider').lean()).map((t) => [String(t._id), t]));
  return {
    trainings: out,
    history: history.map((h) => ({ ...completionView(h as IHrmsTrainingCompletion)!, training: { _id: h.trainingId, title: titles.get(String(h.trainingId))?.title ?? 'Training', provider: titles.get(String(h.trainingId))?.provider } })),
  };
}

/** I completed a training assigned to me (again, to renew it), with the certificate when it needs one. */
export async function completeMyTraining(workspaceId: string | null | undefined, employee: { _id: unknown }, trainingId: string, input: Record<string, unknown>, file: UploadedFile | undefined, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const t = (await trainingIn(orgOid, trainingId)).toObject() as IHrmsTraining;
  const me = (await HrmsEmployee.findById(employee._id).select(PERSON).lean()) as Person;
  if (!t.active || !coversEmployee(t, me, await teamUserIds(orgOid, t.teamIds ?? []))) throw new ApiError(404, 'Training not found');
  return completionView(await createCompletion(t, me, input, file, userId));
}

export async function myCertificateFile(workspaceId: string | null | undefined, employee: { _id: unknown }, completionId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(completionId)) throw new ApiError(404, 'Certificate not found');
  const c = await HrmsTrainingCompletion.findOne({ _id: completionId, taskflowOrganizationId: orgOid, employeeId: employee._id }).lean();
  if (!c?.certificate) throw new ApiError(404, 'Certificate not found');
  return { key: c.certificate.key, name: c.certificate.originalName };
}

// ── Reminders ─────────────────────────────────────────────────────────────────

/**
 * Scheduled job: tells people a training has reached them, then once when it is due soon or a completion is about to
 * expire, and weekly while it is overdue or expired. For a mandatory training their manager hears too once it is
 * overdue or expired.
 */
export async function remindTrainings(now = new Date()): Promise<number> {
  const today = localToday(now);
  const trainings = (await HrmsTraining.find({ active: true }).limit(500).lean()) as IHrmsTraining[];
  const daysByOrg = new Map<string, number>();
  let sent = 0;
  for (const t of trainings) {
    const org = String(t.taskflowOrganizationId);
    if (!daysByOrg.has(org)) daysByOrg.set(org, await remindDays(t.taskflowOrganizationId));
    for (const r of await statusRows(t, await audienceOf(t), today, daysByOrg.get(org)!)) {
      if (r.status === 'done' || r.status === 'to_do' || !r.date) continue;
      const week = r.daysLeft !== null && r.daysLeft < 0 ? `:${Math.floor(-r.daysLeft / 7)}` : '';
      if (!(await claimReminder('training', `${t._id}:${r.person._id}:${r.status}:${iso(r.date)}${week}`))) continue;
      const late = r.status === 'overdue' || r.status === 'expired';
      const d = r.daysLeft ?? 0;
      const when = { due_soon: d === 0 ? 'is due today' : `is due in ${d} day${d === 1 ? '' : 's'}`, overdue: `was due ${iso(r.date)}`, expiring: `expires ${iso(r.date)}`, expired: `expired ${iso(r.date)}` }[r.status];
      const meta = { trainingId: String(t._id), employeeId: String(r.person._id) };
      const own = r.person.userId ? String(r.person.userId) : null;
      const manager = t.mandatory && late ? await managerUserIdOf(r.person) : undefined;
      await Promise.all([
        tell(own, `Your ${t.mandatory ? 'mandatory ' : ''}training ${t.title} ${when}`, r.status === 'expiring' || r.status === 'expired' ? 'Take it again and upload the new certificate.' : 'Complete it and mark it done on Me.', '/me?tab=training', meta),
        manager && manager !== own ? tell(manager, `${r.person.name}'s mandatory training ${t.title} ${when}`, 'See My team on Me.', '/me?tab=team', meta) : Promise.resolve(),
      ]);
      sent++;
    }
  }
  return sent;
}
