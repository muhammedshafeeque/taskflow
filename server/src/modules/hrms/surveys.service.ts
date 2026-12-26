/**
 * AUT-190: pulse and engagement surveys with eNPS. HR builds a survey for an audience and a schedule; people answer
 * in Me; results show per team, department or level only for groups at or above the workspace's minimum size.
 * Answers carry no person: who answered is kept apart, sorted by id, only to stop double answers and reminders.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsSurvey, HrmsSurveyResponse, HrmsSurveyRound, QUESTION_KINDS, SURVEY_KINDS } from './models/hrmsSurvey.model';
import { minGroupSize } from './groupSize';
import { runAiJson, type AiActor } from '../ai/layer/ai.layer';

type Oid = mongoose.Types.ObjectId;
const DAY = 86_400_000;
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

/** An id that says nothing about when it was made: the round's opening second and random bytes. */
const blindId = (at: Date) => new mongoose.Types.ObjectId(Math.floor(at.getTime() / 1000).toString(16).padStart(8, '0') + crypto.randomBytes(8).toString('hex'));

// ── Building surveys ────────────────────────────────────────────────────────

function cleanQuestions(raw: unknown) {
  const list = Array.isArray(raw) ? raw : [];
  if (!list.length) throw new ApiError(400, 'Add at least one question');
  if (list.length > 30) throw new ApiError(400, 'A survey can have at most 30 questions');
  return list.map((q, i) => {
    const r = q as Record<string, unknown>;
    const kind = String(r.kind ?? '') as (typeof QUESTION_KINDS)[number];
    if (!QUESTION_KINDS.includes(kind)) throw new ApiError(400, `Question ${i + 1}: kind must be one of ${QUESTION_KINDS.join(', ')}`);
    const text = String(r.text ?? '').trim();
    if (!text) throw new ApiError(400, `Question ${i + 1} needs its text`);
    const options = (Array.isArray(r.options) ? r.options : []).map((o) => String(o ?? '').trim()).filter(Boolean).slice(0, 20);
    if ((kind === 'single' || kind === 'multi') && options.length < 2) throw new ApiError(400, `Question ${i + 1} needs at least two choices`);
    return { key: String(r.key ?? `q${i + 1}`).slice(0, 40), kind, text: text.slice(0, 500), options: kind === 'single' || kind === 'multi' ? options : [], required: r.required !== false && kind !== 'text' };
  });
}

function cleanSurvey(input: Record<string, unknown>) {
  const set: Record<string, unknown> = {};
  if (input.title !== undefined) {
    set.title = String(input.title ?? '').trim();
    if (!set.title) throw new ApiError(400, 'Give the survey a title');
  }
  if (input.description !== undefined) set.description = String(input.description ?? '').slice(0, 2000);
  if (input.kind !== undefined) {
    if (!SURVEY_KINDS.includes(input.kind as never)) throw new ApiError(400, `Kind must be one of ${SURVEY_KINDS.join(', ')}`);
    set.kind = input.kind;
  }
  if (input.questions !== undefined) set.questions = cleanQuestions(input.questions);
  if (input.audience !== undefined) {
    const a = (input.audience ?? {}) as Record<string, unknown>;
    const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);
    const departments = list(a.departments);
    const teamIds = list(a.teamIds).filter((t) => mongoose.Types.ObjectId.isValid(t)).map(oid);
    const levels = list(a.levels);
    set.audience = { everyone: a.everyone === true || (!departments.length && !teamIds.length && !levels.length), departments, teamIds, levels };
  }
  if (input.schedule !== undefined) {
    const s = (input.schedule ?? {}) as Record<string, unknown>;
    const repeat = s.repeat === 'monthly' ? 'monthly' : 'once';
    const dayOfMonth = Math.min(28, Math.max(1, Math.floor(Number(s.dayOfMonth) || 1)));
    const openDays = Math.min(60, Math.max(1, Math.floor(Number(s.openDays) || 7)));
    set.schedule = { repeat, dayOfMonth, openDays };
  }
  if (input.trainingId !== undefined) set.trainingId = input.trainingId && mongoose.Types.ObjectId.isValid(String(input.trainingId)) ? oid(input.trainingId) : undefined;
  return set;
}

export async function createSurvey(workspaceId: string | null | undefined, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const set = cleanSurvey({ title: input.title ?? '', questions: input.questions ?? [], ...input });
  const s = new HrmsSurvey({ taskflowOrganizationId: orgOid, status: 'draft', createdBy: userId });
  s.set(set);
  await s.save();
  logAudit({ userId, action: 'hr.survey.create', resourceType: 'survey', resourceId: String(s._id), meta: { title: s.title, kind: s.kind } });
  return s.toObject();
}

async function surveyIn(orgOid: Oid, id: string) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(404, 'Survey not found');
  const s = await HrmsSurvey.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!s) throw new ApiError(404, 'Survey not found');
  return s;
}

export async function updateSurvey(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  const set = cleanSurvey(input);
  // Questions can't change under answers already given.
  if (set.questions && (await HrmsSurveyResponse.exists({ surveyId: s._id }))) throw new ApiError(409, 'People have already answered, so the questions stay as they are. Copy the survey to ask different ones.');
  s.set(set);
  await s.save();
  logAudit({ userId, action: 'hr.survey.update', resourceType: 'survey', resourceId: id, meta: { changed: Object.keys(set) } });
  return s.toObject();
}

export async function listSurveys(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const surveys = await HrmsSurvey.find({ taskflowOrganizationId: orgOid }).sort({ createdAt: -1 }).lean();
  const rounds = await HrmsSurveyRound.find({ surveyId: { $in: surveys.map((s) => s._id) } }).select('surveyId label opensAt closesAt invited answered').sort({ opensAt: -1 }).lean();
  return surveys.map((s) => ({
    ...s,
    rounds: rounds.filter((r) => String(r.surveyId) === String(s._id)).map((r) => ({ _id: String(r._id), label: r.label, opensAt: r.opensAt, closesAt: r.closesAt, invited: r.invited.length, answered: r.answered.length })),
  }));
}

// ── Who is asked ────────────────────────────────────────────────────────────

type Person = { _id: Oid; userId?: Oid | null; department?: string | null; level?: string | null; joinedDate?: Date };

async function audienceOf(orgOid: Oid, survey: { audience?: { everyone?: boolean; departments?: string[]; teamIds?: unknown[]; levels?: string[] } | null }): Promise<Person[]> {
  const a = survey.audience ?? { everyone: true };
  const people = (await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' } }).select('userId department level joinedDate').lean()) as Person[];
  if (a.everyone) return people;
  const teamUsers = new Set<string>();
  if (a.teamIds?.length) for (const t of await ResourceTeam.find({ _id: { $in: a.teamIds }, taskflowOrganizationId: orgOid }).select('memberIds leadId').lean()) [...t.memberIds, t.leadId].filter(Boolean).forEach((u) => teamUsers.add(String(u)));
  return people.filter((p) => (a.departments ?? []).includes(p.department ?? '') || (a.levels ?? []).includes(p.level ?? '') || (p.userId && teamUsers.has(String(p.userId))));
}

async function invite(round: { _id: unknown; closesAt: Date }, survey: { _id: unknown; title: string }, people: Person[]) {
  for (const p of people) {
    if (!p.userId) continue;
    await notifyUser({ userId: String(p.userId), eventKey: 'hr_survey', title: `Survey: ${survey.title}`, body: `Your answers are anonymous. Open until ${round.closesAt.toISOString().slice(0, 10)}.`, link: '/me?tab=surveys' }).catch(() => undefined);
  }
}

/** Open a round for the survey's audience now (a one-off survey's only round, or this month's). */
async function openRound(orgOid: Oid, survey: InstanceType<typeof HrmsSurvey> | Record<string, unknown>, label: string, now: Date) {
  const s = survey as unknown as { _id: Oid; title: string; schedule?: { openDays?: number }; audience?: never };
  const existing = await HrmsSurveyRound.findOne({ surveyId: s._id, label }).lean();
  if (existing) return existing;
  const people = await audienceOf(orgOid, survey as never);
  const closesAt = new Date(now.getTime() + (s.schedule?.openDays ?? 7) * DAY);
  try {
    const round = await HrmsSurveyRound.create({ taskflowOrganizationId: orgOid, surveyId: s._id, label, opensAt: now, closesAt, invited: people.map((p) => p._id).sort((a, b) => String(a).localeCompare(String(b))) });
    await invite(round, s, people);
    return round.toObject();
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return HrmsSurveyRound.findOne({ surveyId: s._id, label }).lean();
  }
}

const isEvent = (kind?: string | null) => kind !== 'pulse' && Boolean(kind);
const EVENT_DAYS: Record<string, number> = { onboarding_30: 30, onboarding_60: 60, onboarding_90: 90 };

/** Start a survey: a pulse opens its first round now; an event survey waits for people to reach the event. */
export async function activateSurvey(workspaceId: string | null | undefined, id: string, userId: string, now = new Date()) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  if (!s.questions.length) throw new ApiError(400, 'Add questions before starting the survey');
  s.status = 'active';
  await s.save();
  if (!isEvent(s.kind)) await openRound(orgOid, s, s.schedule?.repeat === 'monthly' ? monthKey(now) : 'once', now);
  logAudit({ userId, action: 'hr.survey.activate', resourceType: 'survey', resourceId: id, meta: { kind: s.kind } });
  return s.toObject();
}

export async function closeSurvey(workspaceId: string | null | undefined, id: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  s.status = 'closed';
  await s.save();
  await HrmsSurveyRound.updateMany({ surveyId: s._id, closesAt: { $gt: new Date() } }, { $set: { closesAt: new Date() } });
  logAudit({ userId, action: 'hr.survey.close', resourceType: 'survey', resourceId: id });
  return s.toObject();
}

/** Add someone to this month's round of an event survey (30/60/90 days in, or after a training) and ask them. */
async function inviteToEvent(orgOid: Oid, survey: Record<string, unknown> & { _id: Oid; title: string; schedule?: { openDays?: number } }, person: Person, now: Date) {
  const label = monthKey(now);
  let round = await HrmsSurveyRound.findOne({ surveyId: survey._id, label }).lean();
  if (!round) {
    try {
      round = (await HrmsSurveyRound.create({ taskflowOrganizationId: orgOid, surveyId: survey._id, label, opensAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), closesAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) + ((survey.schedule?.openDays ?? 7) * DAY)), invited: [] })).toObject();
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      round = await HrmsSurveyRound.findOne({ surveyId: survey._id, label }).lean();
    }
  }
  if (!round) return;
  const res = await HrmsSurveyRound.updateOne({ _id: round._id, invited: { $ne: person._id } }, { $push: { invited: { $each: [person._id], $sort: 1 } } });
  if (res.modifiedCount) await invite(round as never, survey, [person]);
}

/** A training was completed: ask the person the training's survey, if there is one (AUT-64). */
export async function onTrainingCompleted(orgOid: Oid, employeeId: unknown, trainingId: unknown, now = new Date()) {
  const surveys = await HrmsSurvey.find({ taskflowOrganizationId: orgOid, status: 'active', kind: 'training', $or: [{ trainingId }, { trainingId: null }, { trainingId: { $exists: false } }] }).lean();
  if (!surveys.length) return;
  const person = (await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('userId department level').lean()) as Person | null;
  if (!person) return;
  for (const s of surveys) await inviteToEvent(orgOid, s as never, person, now);
}

/**
 * The daily work (run by the reminder scheduler): open this month's round of monthly surveys on their day, ask
 * people who reach 30, 60 or 90 days, and remind people two days before a round closes.
 */
export async function runSurveySchedule(now = new Date()): Promise<number> {
  let done = 0;
  const active = await HrmsSurvey.find({ status: 'active' }).lean();
  for (const s of active) {
    const orgOid = s.taskflowOrganizationId as Oid;
    if (s.kind === 'pulse' && s.schedule?.repeat === 'monthly' && now.getUTCDate() >= (s.schedule.dayOfMonth ?? 1)) {
      if (!(await HrmsSurveyRound.exists({ surveyId: s._id, label: monthKey(now) }))) {
        await openRound(orgOid, s as never, monthKey(now), now);
        done++;
      }
    }
    const days = EVENT_DAYS[String(s.kind)];
    if (days) {
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - days * DAY);
      const to = new Date(from.getTime() + DAY);
      const people = (await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' }, joinedDate: { $gte: from, $lt: to } }).select('userId department level').lean()) as Person[];
      for (const p of people) {
        await inviteToEvent(orgOid, s as never, p, now);
        done++;
      }
    }
  }
  // Reminders, once a round, two days before it closes, to people who haven't answered.
  const soon = await HrmsSurveyRound.find({ reminded: false, closesAt: { $gt: now, $lte: new Date(now.getTime() + 2 * DAY) } }).lean();
  for (const r of soon) {
    const s = active.find((x) => String(x._id) === String(r.surveyId));
    if (!s) continue;
    const pending = r.invited.filter((id) => !r.answered.some((a) => String(a) === String(id)));
    const people = await HrmsEmployee.find({ _id: { $in: pending } }).select('userId').lean();
    for (const p of people) {
      if (p.userId) await notifyUser({ userId: String(p.userId), eventKey: 'hr_survey', title: `Reminder: ${s.title}`, body: `Closes on ${r.closesAt.toISOString().slice(0, 10)}. Your answers are anonymous.`, link: '/me?tab=surveys' }).catch(() => undefined);
    }
    await HrmsSurveyRound.updateOne({ _id: r._id }, { $set: { reminded: true } });
    done++;
  }
  return done;
}

// ── Answering (Me) ──────────────────────────────────────────────────────────

/** Open rounds the person was asked and hasn't answered. */
export async function mySurveys(employee: { _id: unknown; taskflowOrganizationId: unknown }, now = new Date()) {
  const me = oid(employee._id);
  const rounds = await HrmsSurveyRound.find({ taskflowOrganizationId: oid(employee.taskflowOrganizationId), invited: me, answered: { $ne: me }, opensAt: { $lte: now }, closesAt: { $gt: now } }).lean();
  const surveys = await HrmsSurvey.find({ _id: { $in: rounds.map((r) => r.surveyId) }, status: 'active' }).select('title description questions').lean();
  return rounds
    .map((r) => {
      const s = surveys.find((x) => String(x._id) === String(r.surveyId));
      return s ? { roundId: String(r._id), closesAt: r.closesAt, title: s.title, description: s.description, questions: s.questions } : null;
    })
    .filter(Boolean);
}

/**
 * Save someone's answers with no person on them. Who answered goes on the round, sorted by id, so the answer and
 * the person can't be lined up by order or time.
 */
export async function answerSurvey(employee: { _id: unknown; taskflowOrganizationId: unknown; userId?: unknown; department?: string | null; level?: string | null }, roundId: string, input: Record<string, unknown>, now = new Date()) {
  if (!mongoose.Types.ObjectId.isValid(roundId)) throw new ApiError(404, 'Survey not found');
  const me = oid(employee._id);
  const orgOid = oid(employee.taskflowOrganizationId);
  const round = await HrmsSurveyRound.findOne({ _id: roundId, taskflowOrganizationId: orgOid, invited: me }).lean();
  if (!round || round.opensAt > now || round.closesAt <= now) throw new ApiError(404, 'This survey is not open for you');
  const survey = await HrmsSurvey.findOne({ _id: round.surveyId, status: 'active' }).lean();
  if (!survey) throw new ApiError(404, 'This survey is not open for you');
  const given = (input.answers ?? {}) as Record<string, unknown>;
  const answers = survey.questions.map((q): { key: string; value: unknown } | null => {
    const v = given[q.key];
    const missing = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
    if (missing) {
      if (q.required) throw new ApiError(400, `Answer "${q.text}"`);
      return null;
    }
    if (q.kind === 'rating' || q.kind === 'enps') {
      const n = Number(v);
      const max = q.kind === 'enps' ? 10 : 5;
      const min = q.kind === 'enps' ? 0 : 1;
      if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `"${q.text}" takes a whole number from ${min} to ${max}`);
      return { key: q.key, value: n };
    }
    if (q.kind === 'single') {
      if (!q.options.includes(String(v))) throw new ApiError(400, `Choose one of the choices for "${q.text}"`);
      return { key: q.key, value: String(v) };
    }
    if (q.kind === 'multi') {
      const list = (Array.isArray(v) ? v : [v]).map(String);
      if (list.some((x) => !q.options.includes(x))) throw new ApiError(400, `Choose from the choices for "${q.text}"`);
      return { key: q.key, value: [...new Set(list)] };
    }
    return { key: q.key, value: String(v).slice(0, 2000) };
  }).filter((a): a is { key: string; value: unknown } => a !== null);

  // Claim the answer first, so a second try fails instead of counting twice.
  const claimed = await HrmsSurveyRound.updateOne({ _id: round._id, answered: { $ne: me } }, { $push: { answered: { $each: [me], $sort: 1 } } });
  if (!claimed.modifiedCount) throw new ApiError(409, 'You have already answered this survey');
  const teams = employee.userId
    ? (await ResourceTeam.find({ taskflowOrganizationId: orgOid, $or: [{ memberIds: oid(employee.userId) }, { leadId: oid(employee.userId) }] }).select('name').lean()).map((t) => t.name).sort()
    : [];
  await HrmsSurveyResponse.create({
    _id: blindId(round.opensAt),
    taskflowOrganizationId: orgOid,
    surveyId: survey._id,
    roundId: round._id,
    department: employee.department || 'No department',
    teams,
    level: employee.level || 'No level',
    answers,
  });
  return { answered: true };
}

// ── Results ─────────────────────────────────────────────────────────────────

type Resp = { department?: string | null; teams?: string[]; level?: string | null; answers: Array<{ key?: string | null; value?: unknown }> };

/** eNPS: the share of 9 and 10 minus the share of 0 to 6, from -100 to 100. */
export function enps(scores: number[]): number | null {
  if (!scores.length) return null;
  const promoters = scores.filter((s) => s >= 9).length;
  const detractors = scores.filter((s) => s <= 6).length;
  return Math.round(((promoters - detractors) / scores.length) * 100);
}

function summarize(questions: Array<{ key: string; kind: string; text: string; options: string[] }>, rows: Resp[]) {
  return questions.map((q) => {
    const values = rows.map((r) => r.answers.find((a) => a.key === q.key)?.value).filter((v) => v !== undefined && v !== null);
    if (q.kind === 'rating' || q.kind === 'enps') {
      const nums = values.map(Number);
      const spread: Record<string, number> = {};
      for (const n of nums) spread[n] = (spread[n] ?? 0) + 1;
      return { key: q.key, kind: q.kind, text: q.text, answers: nums.length, average: nums.length ? Math.round((nums.reduce((s, n) => s + n, 0) / nums.length) * 10) / 10 : null, spread, ...(q.kind === 'enps' ? { enps: enps(nums) } : {}) };
    }
    if (q.kind === 'single' || q.kind === 'multi') {
      const counts: Record<string, number> = Object.fromEntries(q.options.map((o) => [o, 0]));
      for (const v of values) for (const x of Array.isArray(v) ? v : [v]) counts[String(x)] = (counts[String(x)] ?? 0) + 1;
      return { key: q.key, kind: q.kind, text: q.text, answers: values.length, counts };
    }
    // Free text in a random order, so it can't be read against the order people answered.
    const texts = values.map(String).filter(Boolean).sort(() => Math.random() - 0.5);
    return { key: q.key, kind: q.kind, text: q.text, answers: texts.length, texts };
  });
}

/**
 * Results for a round (or every round), split by department, team or level. A group under the workspace's minimum
 * size shows only that it is too small; the whole is shown only when it is big enough too.
 */
export async function surveyResults(workspaceId: string | null | undefined, id: string, opts: { roundId?: string; groupBy?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  const min = await minGroupSize(orgOid);
  const filter: Record<string, unknown> = { surveyId: s._id };
  if (opts.roundId && mongoose.Types.ObjectId.isValid(opts.roundId)) filter.roundId = oid(opts.roundId);
  const rows = (await HrmsSurveyResponse.find(filter).select('department teams level answers').lean()) as Resp[];
  const by = ['department', 'team', 'level'].includes(String(opts.groupBy)) ? String(opts.groupBy) : 'all';
  const groups = new Map<string, Resp[]>();
  for (const r of rows) {
    const keys = by === 'all' ? ['Everyone'] : by === 'team' ? (r.teams?.length ? r.teams : ['No team']) : [String((r as unknown as Record<string, unknown>)[by] ?? 'None')];
    for (const k of keys) groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const questions = s.questions.map((q) => ({ key: q.key, kind: q.kind, text: q.text, options: q.options }));
  return {
    survey: { _id: String(s._id), title: s.title },
    minGroupSize: min,
    groupBy: by,
    responses: rows.length >= min ? rows.length : null,
    groups: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([group, list]) => (list.length >= min ? { group, responses: list.length, questions: summarize(questions, list) } : { group, responses: null, hidden: true, note: `Fewer than ${min} answers, so this group's results aren't shown` })),
  };
}

/** eNPS by round over time, for the whole survey (rounds under the minimum show as hidden). */
export async function surveyTrend(workspaceId: string | null | undefined, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  const min = await minGroupSize(orgOid);
  const key = s.questions.find((q) => q.kind === 'enps')?.key;
  const rounds = await HrmsSurveyRound.find({ surveyId: s._id }).sort({ opensAt: 1 }).lean();
  const out = [];
  for (const r of rounds) {
    const rows = (await HrmsSurveyResponse.find({ roundId: r._id }).select('answers').lean()) as Resp[];
    const scores = key ? rows.map((x) => x.answers.find((a) => a.key === key)?.value).filter((v) => v !== undefined).map(Number) : [];
    out.push(rows.length >= min ? { label: r.label, responses: rows.length, invited: r.invited.length, enps: enps(scores) } : { label: r.label, responses: null, invited: r.invited.length, hidden: true });
  }
  return { survey: { _id: String(s._id), title: s.title }, minGroupSize: min, rounds: out };
}

/** Themes in a group's free-text answers, through the shared AI layer (AUT-111); only for groups big enough to show. */
export async function surveyThemes(actor: AiActor, id: string, opts: { roundId?: string; groupBy?: string; group?: string; questionKey?: string }) {
  const results = await surveyResults(actor.orgId, id, opts);
  const group = results.groups.find((g) => g.group === (opts.group ?? 'Everyone'));
  if (!group || !('questions' in group) || !group.questions) throw new ApiError(404, `There are fewer than ${results.minGroupSize} answers for this group`);
  const texts = group.questions.filter((q) => q.kind === 'text' && (!opts.questionKey || q.key === opts.questionKey)).flatMap((q) => ('texts' in q ? q.texts ?? [] : []));
  if (texts.length < results.minGroupSize) throw new ApiError(422, 'There are too few written answers to sum up');
  const { data, ai } = await runAiJson<{ themes?: Array<{ theme?: string; summary?: string; mentions?: number }> }>(actor, {
    feature: 'survey_themes',
    records: [],
    used: ['Written answers of one group, with no names, ids or dates'],
    system: 'You group anonymous employee survey answers into 3 to 6 themes. Never guess who wrote anything, never quote an answer that could identify someone, and keep each summary to one sentence. Reply as JSON: {"themes":[{"theme":"...","summary":"...","mentions":N}]}.',
    user: texts.map((t, i) => `${i + 1}. ${t}`).join('\n'),
    maxTokens: 1200,
  });
  return { group: group.group, themes: (data.themes ?? []).slice(0, 6).map((t) => ({ theme: String(t.theme ?? ''), summary: String(t.summary ?? ''), mentions: Number(t.mentions) || null })), ai };
}

/** An action a team agrees on from the results, with an owner who is told. */
export async function addSurveyAction(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  const text = String(input.text ?? '').trim();
  if (!text) throw new ApiError(400, 'Say what will be done');
  const owner = input.ownerUserId && mongoose.Types.ObjectId.isValid(String(input.ownerUserId)) ? oid(input.ownerUserId) : undefined;
  const dueDate = input.dueDate ? new Date(String(input.dueDate)) : undefined;
  s.actions.push({ group: String(input.group ?? 'Everyone'), text: text.slice(0, 1000), ownerUserId: owner, dueDate: dueDate && !Number.isNaN(dueDate.getTime()) ? dueDate : undefined, addedBy: oid(userId) } as never);
  await s.save();
  if (owner) await notifyUser({ userId: String(owner), eventKey: 'hr_survey', title: `Action from "${s.title}"`, body: text.slice(0, 200), link: '/hrms/surveys' }).catch(() => undefined);
  logAudit({ userId, action: 'hr.survey.action', resourceType: 'survey', resourceId: id, meta: { group: input.group ?? 'Everyone' } });
  return s.toObject().actions;
}

export async function setSurveyActionDone(workspaceId: string | null | undefined, id: string, actionId: string, done: boolean, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await surveyIn(orgOid, id);
  const a = s.actions.find((x) => String((x as { _id?: unknown })._id) === actionId);
  if (!a) throw new ApiError(404, 'Action not found');
  a.done = done;
  await s.save();
  logAudit({ userId, action: 'hr.survey.action_done', resourceType: 'survey', resourceId: id, meta: { actionId, done } });
  return s.toObject().actions;
}
