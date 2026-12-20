/**
 * From a signed-off requirement to a ready backlog (AUT-113). The AI proposes epics, stories, criteria and test cases;
 * nothing exists until the person ticks it. It is then created through the REST API with their own sign-in. When stories
 * exist already, only the differences are proposed.
 */
import mongoose from 'mongoose';
import { getProjectPermissionsForUser } from '../../../middleware/requireProjectPermission';
import { PROJECT_PERMISSIONS } from '../../../shared/constants/permissions';
import { ApiError } from '../../../utils/ApiError';
import { plain } from '../../ai/ai.service';
import { assertAi, recordOutcome } from '../../ai/layer/ai.layer';
import { logAudit } from '../../auditLogs/logAudit';
import { Issue } from '../../issues/issue.model';
import { AtriumApi, AtriumApiError } from '../../mcp/mcp.api';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { getClosedStatusNamesFromStatuses } from '../../projects/statusClassification';
import { Sprint } from '../../sprints/sprint.model';
import { Requirement } from '../requirement.models';
import { Likeness, estimateFrom, finishedWork } from './plan.estimates';
import { RequirementPlan, RequirementStory, type Criterion, type IPlan, type PlanItem } from './plan.models';
import { MAX_CONTENT, asText, criterionOf, writeDetails, writeOutline, type Detail, type Subject } from './plan.write';

export interface Planner { id: string; permissions: string[]; orgId: string; authorization: string }
const P = PROJECT_PERMISSIONS;
const NEEDS: Array<[string, string]> = [
  [P.ISSUE.ISSUE.READ, 'see issues'], [P.ISSUE.ISSUE.CREATE, 'create issues'], [P.ISSUE.ISSUE.UPDATE, 'change issues'], [P.ISSUE.COMMENT.CREATE, 'comment on issues'], [P.TEST_MANAGEMENT.SUITE.UPDATE, 'create test cases'],
];
const KEEP_MS = 30 * 86_400_000;
/** A step cut off by a restart may be tried again after this long. */
const STALE_MS = 2 * 60_000;
const RUN_MS = 10 * 60_000;
const PER_CALL = 5;
const AT_ONCE = 4;
/** From here an open issue is probably the same work. */
const SAME = 0.45;
const MAYBE = 'This was interrupted. Check whether it was created before you try again';

const actorOf = (w: Planner) => ({ userId: w.id, permissions: w.permissions, orgId: w.orgId });
const isId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const id = (v: unknown) => String(v);
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const paragraphs = (s: string) => s.split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => `<p>${escape(l)}</p>`).join('');

const running = new Set<Promise<unknown>>();
/** For tests: waits until every plan is written. */
export const flushPlans = async () => {
  while (running.size) await Promise.all(running);
};

async function requirementOf(projectId: string, reqId: string) {
  const r = isId(reqId) ? await Requirement.findOne({ _id: reqId, project: projectId }).lean() : null;
  if (!r) throw new ApiError(404, 'Requirement not found');
  return r;
}
const signedVersion = (r: { versions: Array<{ version: number; content?: string | null; signOff?: { decision?: string } | null }> }) => [...r.versions].reverse().find((v) => v.signOff?.decision === 'signed');

/** Null when this person may create everything a plan holds; else what is missing. */
async function missingRight(w: Planner, projectId: string): Promise<string | null> {
  const [held, member] = await Promise.all([getProjectPermissionsForUser(projectId, w.id, w.permissions, w.orgId), ProjectMember.exists({ project: projectId, user: w.id })]);
  const no = NEEDS.filter(([p]) => !held.includes(p)).map(([, what]) => what);
  if (no.length) return `To plan from a requirement, you need the right to ${no.join(' and ')} in this project`;
  return member ? null : 'To plan from a requirement, you need to be a member of this project';
}

const typesOf = (project: { issueTypes?: unknown }) => {
  const names = ((project.issueTypes ?? []) as Array<{ name: string }>).map((t) => t.name);
  const epic = names.find((n) => /^epic$/i.test(n)) ?? null;
  const work = names.filter((n) => n !== epic);
  return { names, epic, story: work.find((n) => /story/i.test(n)) ?? work.find((n) => /task/i.test(n)) ?? work[0] ?? null };
};

/** The stories planned from a requirement before that still exist. */
async function tracesOf(reqId: string, closed: Set<string>) {
  const traces = await RequirementStory.find({ requirementId: reqId }).sort({ createdAt: 1 }).lean();
  const issues = new Map((await Issue.find({ _id: { $in: traces.map((t) => t.issueId) } }).select('key title description status parent priority type timeEstimateMinutes').lean()).map((i) => [id(i._id), i]));
  return traces.flatMap((trace) => {
    const issue = issues.get(id(trace.issueId));
    return issue ? [{ trace, issue, finished: closed.has(issue.status) }] : [];
  });
}
type Traced = Awaited<ReturnType<typeof tracesOf>>[number];

// ── Proposing ────────────────────────────────────────────────────────────

export async function startPlan(w: Planner, projectId: string, reqId: string) {
  const r = await requirementOf(projectId, reqId);
  const v = signedVersion(r);
  if (!v) throw new ApiError(409, 'The customer has not signed off this requirement yet');
  if (String(v.content ?? '').length > MAX_CONTENT) throw new ApiError(400, `This requirement is too long to plan at once (over ${MAX_CONTENT.toLocaleString('en')} characters). Split it into smaller requirements`);
  const no = await missingRight(w, projectId);
  if (no) throw new ApiError(403, no);
  await assertAi(actorOf(w), 'requirement_plan');
  const base = await RequirementStory.findOne({ requirementId: r._id }).sort({ version: -1 }).select('version').lean();

  const mine = { requirementId: r._id, userId: w.id };
  const old = await RequirementPlan.findOne(mine).lean();
  if (old) {
    if (isRunning(old as unknown as IPlan)) throw new ApiError(409, 'The plan is being written');
    if (old.items.some((i) => i.status === 'creating' && Date.now() - old.updatedAt.getTime() < STALE_MS)) throw new ApiError(409, 'The last plan is still being created');
    await RequirementPlan.deleteOne({ _id: old._id });
    // Someone who starts over had no use for what was proposed.
    if (!old.items.some((i) => i.status === 'created')) await Promise.all(old.aiActivityIds.map((a) => recordOutcome(actorOf(w), a, 'dismissed')));
  }
  let plan;
  try {
    plan = await RequirementPlan.create({ ...mine, taskflowOrganizationId: w.orgId, project: projectId, version: v.version, baseVersion: base?.version ?? null, expiresAt: new Date(Date.now() + KEEP_MS) });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'The plan is being written');
    throw err;
  }
  const planId = plan._id;
  const job: Promise<unknown> = propose(w, projectId, reqId, planId)
    .catch(async (err) => {
      if (!(err instanceof ApiError)) console.error('[requirement plan]', err);
      await RequirementPlan.updateOne({ _id: planId }, { $set: { status: 'failed', error: err instanceof ApiError ? err.message : 'Something went wrong. Try again' } });
    })
    .catch((err) => console.error('[requirement plan]', err))
    .finally(() => running.delete(job));
  running.add(job);
  logAudit({ userId: w.id, action: 'ai.requirement.plan', resourceType: 'requirement', resourceId: reqId, meta: { version: v.version, baseVersion: base?.version } });
  return getPlan(w, projectId, reqId);
}
const isRunning = (p: Pick<IPlan, 'status' | 'updatedAt'>) => p.status === 'running' && Date.now() - p.updatedAt.getTime() < RUN_MS;

async function subjectOf(projectId: string, r: Awaited<ReturnType<typeof requirementOf>>, version: number, baseVersion: number | null) {
  const project = await Project.findById(projectId).select('name statuses issueTypes priorities').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const closed = new Set(getClosedStatusNamesFromStatuses(project.statuses));
  const [traced, sprint] = await Promise.all([
    tracesOf(id(r._id), closed),
    Sprint.findOne({ project: projectId, startDate: { $ne: null }, endDate: { $ne: null } }).sort({ startDate: -1 }).select('startDate endDate').lean(),
  ]);
  const epics = await Issue.find({ _id: { $in: traced.map((t) => t.issue.parent).filter(Boolean) } }).select('title').lean();
  const content = (n: number) => String(r.versions.find((x) => x.version === n)?.content ?? '');
  const subject: Subject = {
    projectId, projectName: project.name, key: r.key, title: r.title, version, content: content(version),
    before: baseVersion && baseVersion !== version ? { version: baseVersion, content: content(baseVersion) } : null,
    existing: traced.map((t, i) => ({ ref: `S${i + 1}`, title: t.issue.title, finished: t.finished, criteria: refs(t) })),
    epics: epics.map((e, i) => ({ ref: `E${i + 1}`, title: e.title })),
    priorities: ((project.priorities ?? []) as Array<{ name: string }>).map((p) => p.name),
    sprintDays: sprint ? Math.max(1, Math.round((sprint.endDate!.getTime() - sprint.startDate!.getTime()) / 86_400_000)) : null,
  };
  return { subject, project, traced, epics, closed };
}
const refs = (t: Traced) => t.trace.criteria.map((c, i) => ({ ref: `C${i + 1}`, text: asText(c) }));

/** Puts the written criteria next to the ones that exist, so that their test cases are kept. */
function mergeCriteria(detail: Detail, traced: Traced | undefined): Pick<PlanItem, 'criteria' | 'droppedTests'> {
  const old = traced?.trace.criteria ?? [];
  const used = new Set<number>();
  const criteria = detail.criteria.map(({ was, ...c }): Criterion => {
    const i = was ? Number(was.slice(1)) - 1 : -1;
    const before = !used.has(i) ? old[i] : undefined;
    if (!before) return { ...c, testCaseId: null, state: 'new' };
    used.add(i);
    return { ...c, testCaseId: before.testCaseId ?? null, state: asText(before) === asText(c) ? 'same' : 'changed' };
  });
  return { criteria, droppedTests: old.flatMap((c, i) => (!used.has(i) && c.testCaseId ? [c.testCaseId] : [])) };
}

async function propose(w: Planner, projectId: string, reqId: string, planId: mongoose.Types.ObjectId) {
  const plan = (await RequirementPlan.findById(planId).lean())! as unknown as IPlan;
  const r = await requirementOf(projectId, reqId);
  const { subject, project, traced, epics, closed } = await subjectOf(projectId, r, plan.version, plan.baseVersion);
  const types = typesOf(project);
  const actor = actorOf(w);
  const { outline, ai } = await writeOutline(actor, subject);
  const activity = [ai.id];

  const blank = (kind: PlanItem['kind'], title: string, description: string): PlanItem => ({
    _id: new mongoose.Types.ObjectId(), kind, action: 'new', title, description, issueType: kind === 'epic' ? types.epic : types.story, priority: null, epicItemId: null, epicIssueId: null,
    criteria: [], droppedTests: [], why: '', before: null, estimate: null, estimateMinutes: null, duplicates: [], note: null, issueId: null, issueKey: null, updated: false, status: 'proposed', error: null,
  });
  const newEpics = new Map(types.epic ? outline.epics.filter((e) => outline.stories.some((s) => s.action === 'new' && s.epic === e.ref)).map((e) => [e.ref, blank('epic', e.title, e.description)]) : []);
  const touched = new Set<string>();
  const stories = outline.stories.flatMap((s): Array<{ item: PlanItem; old?: Traced }> => {
    const old = s.action === 'new' ? undefined : traced[Number(s.ref?.slice(1)) - 1];
    if (s.action !== 'new') {
      if (!old || touched.has(id(old.issue._id))) return [];
      touched.add(id(old.issue._id));
    }
    const item = { ...blank('story', s.title || old!.issue.title, s.description), why: s.why, priority: subject.priorities.find((p) => p.toLowerCase() === s.priority?.toLowerCase()) ?? null };
    // Finished work stays as it was signed and delivered; the difference is new work.
    if (old && !old.finished) {
      const i = old.issue;
      Object.assign(item, { action: s.action, issueId: id(i._id), issueKey: i.key ?? null, issueType: i.type, priority: i.priority, estimateMinutes: i.timeEstimateMinutes ?? null, epicIssueId: i.parent ? id(i.parent) : null, before: { title: i.title, criteria: refs(old).map((c) => c.text) } });
      if (s.action === 'remove') item.title = i.title;
      return [{ item, old }];
    }
    if (old && s.action === 'remove') return [];
    item.epicItemId = s.epic && newEpics.has(s.epic) ? id(newEpics.get(s.epic)!._id) : null;
    if (!item.epicItemId) item.epicIssueId = (s.epic?.startsWith('E') && epics[Number(s.epic.slice(1)) - 1] ? id(epics[Number(s.epic.slice(1)) - 1]._id) : null) ?? (old?.issue.parent ? id(old.issue.parent) : null);
    return [{ item }];
  });

  const write = stories.filter((s) => s.item.action !== 'remove');
  const batches = Array.from({ length: Math.ceil(write.length / PER_CALL) }, (_x, i) => write.slice(i * PER_CALL, (i + 1) * PER_CALL));
  const details = async () => {
    const todo = [...batches];
    const work = async () => {
      for (let batch = todo.shift(); batch; batch = todo.shift()) {
        try {
          const res = await writeDetails(actor, subject, batch.map(({ item, old }) => ({ title: item.title, description: item.description, criteria: old ? refs(old) : [] })));
          activity.push(res.ai.id);
          batch.forEach(({ item, old }, i) => {
            const d = res.details[i];
            if (d) Object.assign(item, mergeCriteria(d, old));
            else item.note = 'The AI wrote no criteria for this story';
          });
        } catch (err) {
          if (!(err instanceof ApiError)) console.error('[requirement plan] criteria', err);
          for (const { item } of batch) item.note = `The criteria could not be written: ${err instanceof ApiError ? err.message : 'something went wrong'}`;
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
  };
  const open = async () => {
    const known = new Set(traced.map((t) => id(t.issue._id)));
    const rows = await Issue.find({ project: projectId, status: { $nin: [...closed] } }).select('key title description status').sort({ updatedAt: -1 }).limit(1500).lean();
    return new Likeness(rows.filter((i) => !known.has(id(i._id))).map((i) => ({ id: id(i._id), key: i.key ?? '', title: i.title, body: plain(i.description, 1500), status: i.status })));
  };
  const [, done, current] = await Promise.all([details(), finishedWork(w).then((x) => new Likeness(x)), open()]);
  for (const { item } of stories) {
    if (item.action !== 'new') continue;
    item.estimate = estimateFrom(done, item.title, item.description);
    item.estimateMinutes = item.estimate?.minutes ?? null;
    item.duplicates = current.find(item.title, item.description, SAME, 3).map(({ item: d }) => ({ id: d.id, key: d.key, title: d.title, status: d.status }));
  }
  await RequirementPlan.updateOne({ _id: planId }, { $set: { status: 'ready', error: null, aiActivityIds: activity, items: [...newEpics.values(), ...stories.map((s) => s.item)], questions: outline.questions.map((text) => ({ text })) } });
}

// ── Reviewing ────────────────────────────────────────────────────────────

async function load(w: Planner, projectId: string, reqId: string): Promise<IPlan | null> {
  if (!isId(reqId)) throw new ApiError(404, 'Requirement not found');
  return (await RequirementPlan.findOne({ requirementId: reqId, project: projectId, userId: w.id }).lean()) as unknown as IPlan | null;
}
async function mustLoad(w: Planner, projectId: string, reqId: string) {
  const plan = await load(w, projectId, reqId);
  if (!plan) throw new ApiError(404, 'There is no plan for this requirement. Make a new one');
  return plan;
}

/** This person's plan for a requirement, and what they can choose while reviewing it. */
export async function getPlan(w: Planner, projectId: string, reqId: string) {
  const r = await requirementOf(projectId, reqId);
  const [plan, no, project, planned] = await Promise.all([
    load(w, projectId, reqId), missingRight(w, projectId), Project.findById(projectId).select('issueTypes priorities').lean(),
    RequirementStory.findOne({ requirementId: reqId }).sort({ version: -1 }).select('version').lean(),
  ]);
  const types = typesOf(project ?? {});
  const epicIds = [...new Set((plan?.items ?? []).map((i) => i.epicIssueId).filter(isId))];
  const epics = epicIds.length ? await Issue.find({ _id: { $in: epicIds }, project: projectId }).select('key title').lean() : [];
  const stale = plan ? plan.updatedAt.getTime() < Date.now() - STALE_MS : false;
  const cut = plan?.status === 'running' && !isRunning(plan);
  return {
    /** Why this person cannot plan; null when they can. */
    blocked: no,
    signedVersion: signedVersion(r)?.version ?? null,
    plannedVersion: planned?.version ?? null,
    types: types.names.filter((n) => n !== types.epic),
    priorities: ((project?.priorities ?? []) as Array<{ name: string }>).map((p) => p.name),
    epics: epics.map((e) => ({ id: id(e._id), key: e.key ?? '', title: e.title })),
    plan: plan && {
      version: plan.version, baseVersion: plan.baseVersion, status: cut ? ('failed' as const) : plan.status, error: cut ? 'This was interrupted. Try again' : plan.error, createdAt: plan.createdAt,
      items: plan.items.map(({ _id, ...i }) => ({ id: id(_id), ...i, ...(i.status === 'creating' && stale ? { status: 'failed' as const, error: MAYBE } : {}) })),
      questions: plan.questions.map((q) => ({ id: id(q._id), text: q.text, sent: q.sent })),
    },
  };
}

/** Write one story again, following what the person asks. */
export async function regenerate(w: Planner, projectId: string, reqId: string, itemId: string, hint: unknown) {
  const plan = await mustLoad(w, projectId, reqId);
  const item = plan.items.find((i) => id(i._id) === itemId);
  if (!item || item.kind !== 'story' || item.action === 'remove') throw new ApiError(404, 'Story not found');
  if (item.status !== 'proposed') throw new ApiError(409, 'This story was created already');
  const { subject, traced } = await subjectOf(projectId, await requirementOf(projectId, reqId), plan.version, plan.baseVersion);
  const old = item.action === 'change' ? traced.find((t) => id(t.issue._id) === item.issueId) : undefined;
  const { details, ai } = await writeDetails(actorOf(w), subject, [{ title: item.title, description: item.description, criteria: old ? refs(old) : [] }], String(hint ?? '').trim().slice(0, 1000));
  const d = details[0];
  if (!d) throw new ApiError(502, 'The AI gave no usable answer. Try again');
  const next: Partial<PlanItem> = { ...mergeCriteria(d, old), title: d.title || item.title, description: d.description || item.description, note: null };
  if (item.action === 'new') {
    next.estimate = estimateFrom(new Likeness(await finishedWork(w)), next.title!, next.description!);
    next.estimateMinutes = next.estimate?.minutes ?? null;
  }
  const done = await RequirementPlan.updateOne(
    { _id: plan._id, items: { $elemMatch: { _id: itemId, status: 'proposed' } } },
    { $set: Object.fromEntries(Object.entries(next).map(([k, v]) => [`items.$.${k}`, v])), $push: { aiActivityIds: ai.id } }
  );
  if (!done.modifiedCount) throw new ApiError(409, 'This story was created in the meantime');
  return getPlan(w, projectId, reqId);
}

export async function discardPlan(w: Planner, projectId: string, reqId: string) {
  const plan = await mustLoad(w, projectId, reqId);
  if (isRunning(plan)) throw new ApiError(409, 'The plan is being written');
  await RequirementPlan.deleteOne({ _id: plan._id });
  if (!plan.items.some((i) => i.status === 'created')) await Promise.all(plan.aiActivityIds.map((a) => recordOutcome(actorOf(w), a, 'dismissed')));
}

/** The questions the person picked, as they edited them, become a comment that the customer reads in the portal. */
export async function sendQuestions(w: Planner, projectId: string, reqId: string, raw: unknown) {
  const plan = await mustLoad(w, projectId, reqId);
  const asked = (Array.isArray(raw) ? raw : []).map((q) => ({ id: String(q?.id ?? ''), text: String(q?.text ?? '').trim().slice(0, 1000) })).filter((q) => q.text && plan.questions.some((x) => id(x._id) === q.id && !x.sent));
  if (!asked.length) throw new ApiError(400, 'Choose the questions to send');
  const claimed = await RequirementPlan.updateOne(
    { _id: plan._id, questions: { $not: { $elemMatch: { _id: { $in: asked.map((q) => q.id) }, sent: true } } } },
    { $set: { 'questions.$[q].sent': true } },
    { arrayFilters: [{ 'q._id': { $in: asked.map((q) => new mongoose.Types.ObjectId(q.id)) } }] }
  );
  if (!claimed.modifiedCount) throw new ApiError(409, 'These questions were sent already');
  const { addComment } = await import('../requirements.service');
  await addComment(projectId, reqId, asked.length === 1 ? asked[0].text : asked.map((q, i) => `${i + 1}. ${q.text}`).join('\n'), w.id);
  return getPlan(w, projectId, reqId);
}

// ── Creating ─────────────────────────────────────────────────────────────

function editsOf(raw: Record<string, unknown>, item: PlanItem): Partial<PlanItem> {
  const out: Partial<PlanItem> = {};
  if (typeof raw.title === 'string') out.title = raw.title.trim().slice(0, 200);
  if (out.title === '') throw new ApiError(400, 'Every item needs a title');
  if (typeof raw.description === 'string') out.description = raw.description.trim().slice(0, 10_000);
  for (const k of ['issueType', 'priority'] as const) if (raw[k] !== undefined) out[k] = raw[k] ? String(raw[k]).slice(0, 60) : null;
  if (raw.epicItemId !== undefined) out.epicItemId = isId(raw.epicItemId) ? raw.epicItemId : null;
  if (raw.epicIssueId !== undefined) out.epicIssueId = isId(raw.epicIssueId) ? raw.epicIssueId : null;
  if (raw.estimateMinutes !== undefined) {
    const n = Number(raw.estimateMinutes);
    if (raw.estimateMinutes !== null && (!Number.isFinite(n) || n < 0 || n > 600_000)) throw new ApiError(400, 'The estimate must be a number of hours');
    out.estimateMinutes = raw.estimateMinutes === null || !n ? null : Math.round(n);
  }
  if (Array.isArray(raw.criteria)) {
    // Test cases may only be the ones this story already has.
    const own = new Map(item.criteria.filter((c) => c.testCaseId).map((c) => [c.testCaseId!, c]));
    const same = (a: Criterion, b: Detail['criteria'][number]) => asText(a) === asText(b) && a.test.title === b.test.title && a.test.steps === b.test.steps && a.test.expected === b.test.expected;
    out.criteria = (raw.criteria as Array<Record<string, unknown>>).slice(0, 30).map((c): Criterion => {
      const { was: _was, ...clean } = criterionOf(c ?? {});
      if (!clean.then) throw new ApiError(400, `Every criterion needs a result ("then"): ${out.title ?? item.title}`);
      const before = own.get(String(c.testCaseId ?? ''));
      if (before) own.delete(before.testCaseId!);
      return { ...clean, testCaseId: before?.testCaseId ?? null, state: !before ? 'new' : same(before, { ...clean, was: null }) ? before.state : 'changed' };
    });
    out.droppedTests = [...new Set([...item.droppedTests, ...own.keys()])];
  }
  return out;
}

/** Create the ticked items, each once and epics first. One that fails does not stop the others, and goes on where it stopped when tried again. */
export async function createItems(w: Planner, projectId: string, reqId: string, body: { items?: unknown }) {
  const plan = await mustLoad(w, projectId, reqId);
  if (plan.status !== 'ready') throw new ApiError(409, 'The plan is not ready yet');
  const r = await requirementOf(projectId, reqId);
  if (signedVersion(r)?.version !== plan.version) throw new ApiError(409, `The customer signed off version ${signedVersion(r)?.version} in the meantime. Make a new plan`);
  const no = await missingRight(w, projectId);
  if (no) throw new ApiError(403, no);
  const asked = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
  if (!asked.length) throw new ApiError(400, 'Tick what should be created');
  const ticked = new Map(asked.map((a) => [String(a?.id), a]));
  const work = plan.items.filter((i) => ticked.has(id(i._id))).map((item) => ({ item, edits: editsOf(ticked.get(id(item._id))!, item) }));
  if (work.length !== ticked.size) throw new ApiError(404, 'An item was not found. Reload the page');
  // Array.sort is stable: stories keep the order they should be built in.
  work.sort((a, b) => Number(a.item.kind === 'story') - Number(b.item.kind === 'story'));

  const api = new AtriumApi(w.authorization, w.orgId);
  let changed = false;
  let created = 0;
  for (const { item, edits } of work) {
    const itemId = item._id;
    const save = (set: Record<string, unknown>) => RequirementPlan.updateOne({ _id: plan._id }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`items.$[it].${k}`, v])) }, { arrayFilters: [{ 'it._id': itemId }] });
    const claimed = await RequirementPlan.updateOne(
      { _id: plan._id, $or: [{ items: { $elemMatch: { _id: itemId, status: { $in: ['proposed', 'failed'] } } } }, { items: { $elemMatch: { _id: itemId, status: 'creating' } }, updatedAt: { $lt: new Date(Date.now() - STALE_MS) } }] },
      { $set: { ...Object.fromEntries(Object.entries(edits).map(([k, v]) => [`items.$[it].${k}`, v])), 'items.$[it].status': 'creating', 'items.$[it].error': null } },
      { arrayFilters: [{ 'it._id': itemId }] }
    );
    if (!claimed.modifiedCount) continue;
    try {
      const now = await mustLoad(w, projectId, reqId);
      await createOne(api, now, r.key, now.items.find((i) => id(i._id) === id(itemId))!, save);
      await save({ status: 'created' });
      created++;
      changed ||= Object.entries(edits).some(([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify(item[k as keyof PlanItem] ?? null));
    } catch (err) {
      const known = err instanceof AtriumApiError || err instanceof ApiError;
      if (!known) console.error('[requirement plan] create failed', err);
      await save({ status: 'failed', error: known ? err.message : MAYBE });
    }
  }
  if (created) await Promise.all(plan.aiActivityIds.map((a) => recordOutcome(actorOf(w), a, changed ? 'edited' : 'accepted')));
  logAudit({ userId: w.id, action: 'ai.requirement.create', resourceType: 'requirement', resourceId: reqId, meta: { version: plan.version, created } });
  return getPlan(w, projectId, reqId);
}

const criteriaHtml = (criteria: Criterion[]) => (criteria.length ? `<h3>Acceptance criteria</h3><ul>${criteria.map((c) => `<li><p>${[c.given && `<strong>Given</strong> ${escape(c.given)}`, c.when && `<strong>when</strong> ${escape(c.when)}`, `<strong>then</strong> ${escape(c.then)}`].filter(Boolean).join(', ')}</p></li>`).join('')}</ul>` : '');

type Save = (set: Record<string, unknown>) => Promise<unknown>;
/** Each step is saved as soon as it is done, so that a second try never creates something twice. */
async function createOne(api: AtriumApi, plan: IPlan, reqKey: string, i: PlanItem, save: Save) {
  const projectId = id(plan.project);
  const from = `<p>From ${escape(reqKey)} version ${plan.version}</p>`;
  if (i.kind === 'epic') {
    if (i.issueId) return;
    const made = await api.post<{ _id: string; key?: string }>('/issues', { project: projectId, title: i.title, type: i.issueType ?? undefined, description: `${paragraphs(i.description)}${from}` });
    return void (await save({ issueId: made._id, issueKey: made.key ?? null }));
  }
  const trace = i.issueId ? await RequirementStory.findOne({ requirementId: plan.requirementId, issueId: i.issueId }).lean() : null;
  const tests = `/projects/${projectId}/test-cases`;
  const obsolete = (ids: string[]) => Promise.all(ids.map((t) => api.patch(`${tests}/${t}`, { status: 'obsolete' }).catch(ignoreGone)));

  if (i.action === 'remove') {
    if (!trace) return;
    if (!i.updated) await api.post(`/issues/${i.issueId}/comments`, { body: `${reqKey} version ${plan.version} no longer asks for this. Close it if nothing else needs it.` });
    await save({ updated: true });
    await obsolete(trace.criteria.flatMap((c) => (c.testCaseId ? [c.testCaseId] : [])));
    await RequirementStory.deleteOne({ _id: trace._id });
    return;
  }

  const description = `${paragraphs(i.description)}${criteriaHtml(i.criteria)}${from}`;
  let issueId = i.issueId;
  let written = trace?.writtenDescription ?? '';
  if (i.action === 'change') {
    const issue = await Issue.findById(issueId).select('description').lean();
    if (!issue || !trace) throw new ApiError(404, 'This story no longer exists. Make a new plan');
    if (!i.updated) {
      // A description that someone edited is kept, and the new criteria come below it.
      const own = (issue.description ?? '') === written;
      const text = own ? description : `${issue.description ?? ''}<h3>Changed in ${escape(reqKey)} version ${plan.version}</h3>${paragraphs(i.why)}${criteriaHtml(i.criteria)}`;
      const saved = await api.patch<{ description?: string }>(`/issues/${issueId}`, { title: i.title, description: text, ...(i.priority ? { priority: i.priority } : {}), ...(i.estimateMinutes ? { timeEstimateMinutes: i.estimateMinutes } : {}) });
      written = own ? (saved.description ?? text) : '';
      await RequirementStory.updateOne({ _id: trace._id }, { $set: { version: plan.version, writtenDescription: written } });
      await save({ updated: true });
    }
  } else if (!issueId) {
    let parent = i.epicIssueId;
    if (i.epicItemId) {
      parent = plan.items.find((e) => id(e._id) === i.epicItemId)?.issueId ?? null;
      if (!parent) throw new ApiError(400, 'Its epic was not created. Tick the epic too, or choose no epic');
    }
    const made = await api.post<{ _id: string; key?: string; description?: string }>('/issues', {
      project: projectId, title: i.title, type: i.issueType ?? undefined, priority: i.priority ?? undefined, description, parent: parent ?? undefined, timeEstimateMinutes: i.estimateMinutes ?? undefined,
    });
    issueId = made._id;
    written = made.description ?? description;
    await save({ issueId, issueKey: made.key ?? null });
  }
  const link = (criteria: Criterion[]) =>
    RequirementStory.updateOne(
      { requirementId: plan.requirementId, issueId },
      { $set: { project: projectId, version: plan.version, writtenDescription: written, criteria: criteria.map(({ given, when, then, testCaseId }) => ({ given, when, then, testCaseId })) } },
      { upsert: true }
    );
  // Linked before its test cases, so that a story is never without its requirement.
  await link(i.criteria);

  const criteria = i.criteria.map((c) => ({ ...c }));
  for (const [n, c] of criteria.entries()) {
    const test = { title: c.test.title, steps: c.test.steps, expectedResult: c.test.expected };
    if (c.testCaseId && c.state === 'same') continue;
    if (c.testCaseId && c.state === 'changed') {
      const there = await api.patch(`${tests}/${c.testCaseId}`, test).then(() => true, ignoreGone);
      if (!there) c.testCaseId = null;
    }
    if (!c.testCaseId) c.testCaseId = id((await api.post<{ _id: string }>(tests, { ...test, linkedIssueId: issueId }))._id);
    c.state = 'same';
    await save({ [`criteria.${n}.testCaseId`]: c.testCaseId, [`criteria.${n}.state`]: 'same' });
  }
  await link(criteria);
  await obsolete(i.droppedTests);
}
/** Something a person deleted needs no change. */
function ignoreGone(err: unknown): false {
  if (err instanceof AtriumApiError && err.status === 404) return false;
  throw err;
}

// ── Coverage ─────────────────────────────────────────────────────────────

/** Requirement → stories → criteria → test cases, for the traceability page. */
export async function coverage(projectId: string) {
  const [requirements, traces] = await Promise.all([
    Requirement.find({ project: projectId }).select('key title status versions.version versions.signOff.decision').sort({ createdAt: 1 }).lean(),
    RequirementStory.find({ project: projectId }).sort({ createdAt: 1 }).lean(),
  ]);
  const { TestCase } = await import('../../testCases/testCase.model');
  const [issues, tests] = await Promise.all([
    Issue.find({ _id: { $in: traces.map((t) => t.issueId) } }).select('key title status').lean(),
    TestCase.find({ _id: { $in: traces.flatMap((t) => t.criteria.map((c) => c.testCaseId)).filter(isId) }, project: projectId }).select('title status').lean(),
  ]);
  const issueBy = new Map(issues.map((i) => [id(i._id), i]));
  const testBy = new Map(tests.map((t) => [id(t._id), t]));
  return requirements.map((r) => {
    const stories = traces.filter((t) => id(t.requirementId) === id(r._id)).flatMap((t) => {
      const i = issueBy.get(id(t.issueId));
      if (!i) return [];
      return [{ id: id(i._id), key: i.key ?? id(i._id).slice(-6), title: i.title, status: i.status, version: t.version, criteria: t.criteria.map((c) => {
        const test = testBy.get(c.testCaseId ?? '');
        return { text: asText(c), test: test ? { id: id(test._id), title: test.title, status: test.status } : null };
      }) }];
    });
    const all = stories.flatMap((s) => s.criteria);
    return {
      id: id(r._id), key: r.key, title: r.title, status: r.status, signedVersion: signedVersion(r)?.version ?? null, plannedVersion: stories.length ? Math.max(...stories.map((s) => s.version)) : null,
      stories, criteria: all.length, covered: all.filter((c) => c.test).length,
    };
  });
}
