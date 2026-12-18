import mongoose from 'mongoose';
import { seesAllProjects } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { assertSafeOutboundUrl } from '../../utils/safeUrl';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import type { GrantActor } from '../auth/grantGuard';
import { isPlatformAdmin } from '../auth/grantGuard';
import { User } from '../auth/user.model';
import { isPlatformModuleEnabled } from '../core/core.service';
import { HrmsChecklistTemplate } from '../hrms/models/hrmsPeople.model';
import { HrmsTraining } from '../hrms/models/hrmsTraining.model';
import { MonitorProject } from '../monitor/monitor.models';
import { Project } from '../projects/project.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Role } from '../roles/role.model';
import { getServiceSettings } from '../service-desk/desk.service';
import { ACTIONS, actionDef, fieldsUsed, fillParams, peopleOf, projectOf } from './automations.actions';
import { apiFor, check, heldThisHour, limitsOf, newStepId, OPS, processRun, show, skipPresent } from './automations.engine';
import { EVENTS, eventDef, leadsTo, loadFacts, sampleRecords, type EventDef } from './automations.events';
import { assertCanUseIdentity, missingFor } from './automations.identity';
import { Automation, AutomationClaim, AutomationEvent, AutomationRun, AutomationSettings, type ActionInput, type Condition, type Facts, type IAutomation, type IAutomationRun } from './automations.models';
import { RECIPES } from './automations.recipes';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const HIDDEN = '••••••••';
const isId = (v: unknown) => mongoose.isValidObjectId(String(v ?? ''));
const oid = (v: string) => new mongoose.Types.ObjectId(v);
const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

/** Records are only shown to people who may see them in their own module. */
const maySee = (actor: GrantActor, def: EventDef | undefined) => isPlatformAdmin(actor) || Boolean(def?.needs.every((p) => userHasPermission(actor.permissions, p)));
const mayManage = (actor: GrantActor) => isPlatformAdmin(actor) || userHasPermission(actor.permissions, T.AUTOMATION.MANAGE);

// ── What can be chosen ───────────────────────────────────────────────────────

export async function catalog() {
  const on = new Map<string, boolean>();
  for (const m of new Set(EVENTS.map((e) => e.module))) on.set(m, await isPlatformModuleEnabled(m));
  return {
    events: EVENTS.filter((e) => on.get(e.module)).map(({ key, label, module, fields, hint, find }) => ({ key, label, module, fields, hint, scheduled: Boolean(find), hasProject: leadsTo(eventDef(key)!, 'projectId'), actions: ACTIONS.filter((a) => fits(a.about, eventDef(key)!)).map((a) => a.key) })),
    actions: ACTIONS.map(({ key, label, group, params }) => ({ key, label, group, params })),
    recipes: RECIPES,
  };
}
const fits = (about: string[] | undefined, def: EventDef) => !about || about.some((id) => leadsTo(def, id));

/** Lists for the choices in actions, each only for those who may see that list in its own module. */
export async function options(orgId: string, actor: GrantActor) {
  const can = (...p: string[]) => isPlatformAdmin(actor) || p.some((x) => userHasPermission(actor.permissions, x));
  const org = { taskflowOrganizationId: oid(orgId) };
  const row = (rows: Array<{ _id: unknown; name?: string; title?: string }>) => rows.map((r) => ({ value: String(r._id), label: r.name ?? r.title ?? '' }));
  const allProjects = isPlatformAdmin(actor) || seesAllProjects(actor.permissions);
  const mine = allProjects ? {} : { _id: { $in: await ProjectMember.find({ user: actor.id }).distinct('project') } };
  const projects = await Project.find({ ...org, ...mine, archived: { $ne: true } }).select('name').sort({ name: 1 }).limit(1000).lean();
  const [roles, trainings, checklists, onCall, service, designations] = await Promise.all([
    Role.find().select('name').sort({ name: 1 }).lean(),
    can(T.HR.TRAINING.READ, T.HR.TRAINING.MANAGE) ? HrmsTraining.find({ ...org, active: true }).select('title').sort({ title: 1 }).lean() : [],
    can(T.HR.ONBOARDING.READ, T.HR.ONBOARDING.MANAGE) ? HrmsChecklistTemplate.find(org).select('name').sort({ name: 1 }).lean() : [],
    can(T.MONITOR.PROJECT.READ, T.MONITOR.PROJECT.MANAGE) ? MonitorProject.find(org).select('name').sort({ name: 1 }).lean() : [],
    can(T.SERVICE.TICKET.LIST, T.SERVICE.SETTINGS.MANAGE) ? getServiceSettings(orgId) : null,
    ProjectDesignation.find({ projectId: { $in: projects.map((p) => p._id) } }).select('name projectId').sort({ name: 1 }).lean(),
  ]);
  return {
    projects: row(projects),
    roles: row(roles),
    trainings: row(trainings),
    checklists: row(checklists as Array<{ _id: unknown; name?: string }>),
    onCall: row(onCall),
    supportLevels: (service?.escalation.levels ?? []).map((l) => ({ value: l.key, label: l.name })),
    designations: designations.map((d) => ({ value: String(d._id), label: d.name, projectId: String(d.projectId) })),
  };
}

// ── Automations ──────────────────────────────────────────────────────────────

async function find(orgId: string, id: string): Promise<IAutomation> {
  const a = isId(id) ? await Automation.findOne({ _id: id, taskflowOrganizationId: orgId }).lean() : null;
  if (!a) throw new ApiError(404, 'Automation not found');
  return a;
}

/** Addresses and secrets of webhooks are only for those who set automations up, and secrets for nobody. */
function viewActions(actions: ActionInput[], manage: boolean): ActionInput[] {
  return actions.map((a) => {
    const params = { ...(a.params ?? {}) };
    for (const p of actionDef(a.type)?.params ?? []) if (params[p.key] && (p.type === 'secret' || (p.type === 'url' && !manage))) params[p.key] = HIDDEN;
    return { id: a.id, type: a.type, params };
  });
}

export async function list(orgId: string) {
  const rows = await Automation.find({ taskflowOrganizationId: orgId }).populate<{ identityId: { name: string } | null }>('identityId', 'name').sort({ name: 1 }).lean();
  const held = await heldThisHour(rows.map((a) => String(a._id)));
  return rows.map((a) => ({
    _id: a._id,
    name: a.name,
    description: a.description,
    enabled: a.enabled,
    event: eventDef(a.event)?.label ?? a.event,
    actions: a.actions.map((s) => actionDef(s.type)?.label ?? s.type),
    runsAs: a.identityId?.name ?? null,
    lastRunAt: a.lastRunAt,
    lastStatus: a.lastStatus,
    offReason: a.offReason,
    heldThisHour: held.get(String(a._id)) ?? 0,
  }));
}

export async function get(orgId: string, actor: GrantActor, id: string) {
  const a = await find(orgId, id);
  return { ...a, actions: viewActions(a.actions, mayManage(actor)), heldThisHour: (await heldThisHour([id])).get(id) ?? 0 };
}

/** Checks what was filled in. A draft may have gaps; turning it on may not. */
function clean(input: Record<string, unknown>, before: IAutomation | null, complete: boolean) {
  const name = text(input.name, 120);
  if (!name) throw new ApiError(400, 'Give the automation a name');
  const def = eventDef(String(input.event ?? ''));
  if (!def) throw new ApiError(400, 'Choose what starts the automation');
  const known = new Set(def.fields.map((f) => f.key));

  const conditions = (Array.isArray(input.conditions) ? input.conditions : []).slice(0, 20).map((c: Partial<Condition>) => {
    if (!known.has(String(c?.field))) throw new ApiError(400, 'A condition uses a field this event does not have');
    if (!OPS.includes(c.op as Condition['op'])) throw new ApiError(400, 'Choose how the condition compares');
    const label = def.fields.find((f) => f.key === c.field)!.label;
    const empty = c.value === undefined || c.value === null || c.value === '' || (Array.isArray(c.value) && !c.value.length);
    if (complete && c.op !== 'exists' && empty) throw new ApiError(400, `Fill in the condition on "${label}"`);
    const value = Array.isArray(c.value) ? c.value.slice(0, 50).map((v) => text(v, 200)) : ['number', 'boolean'].includes(typeof c.value) ? c.value : c.value === undefined ? undefined : text(c.value, 200);
    return { field: String(c.field), op: c.op as Condition['op'], value };
  });

  const steps = (Array.isArray(input.actions) ? input.actions : []) as Array<Partial<ActionInput>>;
  if (complete && !steps.length) throw new ApiError(400, 'Add at least one action');
  if (steps.length > 20) throw new ApiError(400, 'An automation can have up to 20 actions');
  const actions = steps.map((s): ActionInput => {
    const action = actionDef(String(s?.type));
    if (!action) throw new ApiError(400, 'Unknown action');
    if (!fits(action.about, def)) throw new ApiError(400, `"${action.label}" does not fit "${def.label}"`);
    const old = before?.actions.find((x) => x.id === s.id && x.type === s.type);
    const params: Record<string, unknown> = {};
    for (const p of action.params) {
      let v = (s.params ?? {})[p.key];
      if (p.type === 'secret' && v === HIDDEN) v = old?.params?.[p.key] ?? '';
      if (p.type === 'people') v = (Array.isArray(v) ? v : []).map(String).slice(0, 50);
      else if (p.type === 'yesno') v = v === true;
      else if (p.type === 'number') v = v === '' || v === undefined || v === null ? '' : Number(v);
      else v = text(v, p.type === 'longtext' ? 5000 : 500);
      if (p.type === 'number' && v !== '' && (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 3650)) throw new ApiError(400, `${action.label}: "${p.label}" must be a whole number from 0 to 3650`);
      for (const ref of p.type === 'person' || p.type === 'people' ? ([] as string[]).concat(v as string | string[]).filter(Boolean) : []) {
        const [kind, value] = ref.split(':');
        const right = kind === 'field' ? def.fields.some((f) => f.key === value && f.type === 'person') : ['user', ...(p.type === 'people' ? ['role', 'oncall'] : [])].includes(kind) && isId(value);
        if (!right) throw new ApiError(400, `${action.label}: "${p.label}" has a choice that does not fit this event`);
      }
      const unknown = fieldsUsed(v).filter((k) => !known.has(k));
      if (unknown.length) throw new ApiError(400, `${action.label}: "${def.label}" has no field {{${unknown[0]}}}`);
      if (p.type === 'project' && v && v !== 'field:projectId' && !isId(v)) throw new ApiError(400, `${action.label}: choose a project`);
      if (p.type === 'project' && v === 'field:projectId' && !leadsTo(def, 'projectId')) throw new ApiError(400, `${action.label}: this event has no project of its own, choose one`);
      if (complete && p.required && (v === '' || (Array.isArray(v) && !v.length))) throw new ApiError(400, `${action.label}: fill in "${p.label}"`);
      if (complete && p.type === 'url') {
        try {
          assertSafeOutboundUrl(String(v), p.label);
        } catch (err) {
          throw new ApiError(400, err instanceof Error ? err.message : 'This address cannot be called');
        }
      }
      params[p.key] = v;
    }
    return { id: text(s.id, 20) || newStepId(), type: action.key, params };
  });
  return {
    def,
    fields: { name, description: text(input.description, 1000) || undefined, event: def.key, match: input.match === 'any' ? ('any' as const) : ('all' as const), conditions, actions, oncePerRecord: input.oncePerRecord === true, identityId: isId(input.identityId) && input.identityId ? oid(String(input.identityId)) : null },
  };
}

export async function save(orgId: string, actor: GrantActor, input: Record<string, unknown>, id?: string) {
  const before = id ? await find(orgId, id) : null;
  const enabled = input.enabled === undefined ? Boolean(before?.enabled) : input.enabled === true;
  const { def, fields } = clean(input, before, enabled);
  // Also for a draft: someone else could turn it on without looking at who it runs as.
  if (fields.identityId) {
    const who = await assertCanUseIdentity(orgId, actor, fields.identityId);
    const lacking = enabled ? await missingFor(who, [...def.needs, ...fields.actions.flatMap((a) => actionDef(a.type)!.needs)]) : [];
    if (lacking.length) throw new ApiError(400, `${who.name} may not do all of this. Its role needs: ${[...new Set(lacking)].join(', ')}`);
  } else if (enabled) throw new ApiError(400, 'Choose the service account it runs as');

  const doc = before
    ? ((await Automation.findByIdAndUpdate(id, { $set: { ...fields, enabled, updatedBy: actor.id, ...(enabled ? { failStreak: 0 } : {}) }, ...(enabled ? { $unset: { offReason: 1 } } : {}) }, { new: true }).lean()) as IAutomation)
    : ((await Automation.create({ ...fields, enabled, taskflowOrganizationId: orgId, createdBy: actor.id, updatedBy: actor.id })).toObject() as IAutomation);
  const sameTrigger = before?.enabled && before.event === doc.event && before.match === doc.match && JSON.stringify(before.conditions) === JSON.stringify(doc.conditions);
  if (enabled && !sameTrigger && input.includePresent !== true) await skipPresent(doc);
  logAudit({ userId: actor.id, action: before ? 'automation.update' : 'automation.create', resourceType: 'automation', resourceId: String(doc._id), meta: { name: doc.name, event: doc.event, enabled, actions: doc.actions.map((a) => a.type), serviceAccount: doc.identityId ? String(doc.identityId) : null } });
  return get(orgId, actor, String(doc._id));
}

export async function setEnabled(orgId: string, actor: GrantActor, id: string, enabled: boolean) {
  const a = await find(orgId, id);
  // Turning one off is always allowed; turning it on is checked like a save.
  if (enabled) return save(orgId, actor, { ...a, enabled: true } as unknown as Record<string, unknown>, id);
  await Automation.updateOne({ _id: id }, { $set: { enabled: false, updatedBy: actor.id } });
  logAudit({ userId: actor.id, action: 'automation.update', resourceType: 'automation', resourceId: id, meta: { name: a.name, enabled: false } });
  return get(orgId, actor, id);
}

export async function remove(orgId: string, actor: GrantActor, id: string) {
  const a = await find(orgId, id);
  await Automation.deleteOne({ _id: id });
  await Promise.all([AutomationRun.deleteMany({ automationId: a._id }), AutomationClaim.deleteMany({ automationId: a._id })]);
  logAudit({ userId: actor.id, action: 'automation.delete', resourceType: 'automation', resourceId: id, meta: { name: a.name } });
}

// ── Trying one out ───────────────────────────────────────────────────────────

const assertSees = (actor: GrantActor, def: EventDef) => {
  if (!maySee(actor, def)) throw new ApiError(403, `You may not see the records of "${def.label}"`);
};

/** Past events to try an automation on. Before any has happened, recent records of the same kind. */
export async function pastEvents(orgId: string, actor: GrantActor, event: string) {
  const def = eventDef(event);
  if (!def) throw new ApiError(400, 'Choose what starts the automation');
  assertSees(actor, def);
  const past = await AutomationEvent.find({ taskflowOrganizationId: orgId, event }).select('title at').sort({ at: -1 }).limit(20).lean();
  const samples = [];
  if (past.length < 5) {
    for (const payload of await sampleRecords(def, oid(orgId))) {
      const x = await loadFacts(def, oid(orgId), payload);
      if (x) samples.push({ id: `record:${String(Object.values(payload)[0])}`, title: x.title, at: null });
    }
  }
  return [...past.map((e) => ({ id: String(e._id), title: e.title ?? '', at: e.at })), ...samples];
}

async function factsOf(orgId: string, def: EventDef, id: string): Promise<{ title: string; facts: Facts }> {
  if (id.startsWith('record:')) {
    const x = isId(id.slice(7)) ? await loadFacts(def, oid(orgId), { [`${def.record}Id`]: id.slice(7) }) : null;
    if (x) return x;
  } else if (isId(id)) {
    const e = await AutomationEvent.findOne({ _id: id, taskflowOrganizationId: orgId, event: def.key }).lean();
    if (e) return { title: e.title ?? '', facts: e.facts as Facts };
  }
  throw new ApiError(404, 'This event is no longer there. Choose another one');
}

/** Says what the automation would do for a past event, and what would stop it. Changes nothing. */
export async function test(orgId: string, actor: GrantActor, input: Record<string, unknown>) {
  const { def, fields } = clean(input, isId(input._id) && input._id ? await find(orgId, String(input._id)) : null, false);
  assertSees(actor, def);
  const { title, facts } = await factsOf(orgId, def, String(input.eventId ?? ''));
  const who = fields.identityId ? await assertCanUseIdentity(orgId, actor, fields.identityId) : null;
  const result = check(def, fields, facts);
  const api = who ? apiFor(orgId, who.id, 'test', []) : null;
  const steps = [];
  for (const s of fields.actions) {
    const action = actionDef(s.type)!;
    const params = fillParams(action, s.params, facts);
    const problems: string[] = [];
    if (who) {
      const project = action.projectNeeds ? { id: s.type === 'create_issue' ? projectOf(params, facts) : String(facts.projectId ?? ''), needs: action.projectNeeds } : undefined;
      const lacking = await missingFor(who, action.needs, project);
      if (lacking.length) problems.push(`${who.name} may not do this. Its role needs: ${lacking.join(', ')}`);
    }
    if (s.type === 'escalate_ticket' && !(await getServiceSettings(orgId)).escalation?.levels?.length) problems.push('Support levels are not set up. Add them in Service settings first');
    const people: string[] = [];
    for (const p of action.params) {
      const v = params[p.key];
      if (p.required && (v === '' || v === undefined || (Array.isArray(v) && !v.length))) problems.push(`"${p.label}" is empty`);
      if ((p.type === 'person' || p.type === 'people') && v && (!Array.isArray(v) || v.length)) {
        const ids = await peopleOf(orgId, v, facts, api).catch((err) => void problems.push(err instanceof Error ? err.message : 'Could not work out who this is'));
        if (ids?.length) people.push(...(await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => u.name));
        else if (ids) problems.push(`"${p.label}" gives nobody for this record`);
      }
    }
    steps.push({ id: s.id, label: action.label, text: `${action.describe(params)}${people.length ? `. To: ${people.join(', ')}` : ''}`, problems });
  }
  const lacking = who ? await missingFor(who, def.needs) : [];
  const problems = [...(who ? [] : ['Choose the service account it runs as']), ...(lacking.length ? [`${who!.name} may not see these records. Its role needs: ${lacking.join(', ')}`] : [])];
  return { title, matched: result.ok, checks: result.checks, values: def.fields.map((f) => ({ label: f.label, value: show(facts[f.key]) })), steps, problems };
}

// ── History ──────────────────────────────────────────────────────────────────

function viewRun(run: IAutomationRun, actor: GrantActor) {
  const seen = maySee(actor, eventDef(run.event));
  return {
    _id: run._id,
    automationId: run.automationId,
    name: run.name,
    event: eventDef(run.event)?.label ?? run.event,
    status: run.status,
    reason: run.reason,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    nextAt: run.nextAt,
    chained: run.chain.length > 1,
    hidden: !seen,
    title: seen ? run.title : null,
    link: seen ? run.link : null,
    checks: seen ? run.checks : [],
    steps: run.steps.map((s) => ({ id: s.id, label: s.label, status: s.status, attempts: s.attempts, message: seen ? s.message : undefined, link: seen ? s.link : undefined })),
  };
}

export async function runs(orgId: string, actor: GrantActor, query: { automationId?: string; status?: string; before?: string }) {
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgId };
  if (query.automationId) filter.automationId = isId(query.automationId) ? query.automationId : null;
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  if (query.before && isId(query.before)) filter._id = { $lt: query.before };
  const rows = await AutomationRun.find(filter).sort({ _id: -1 }).limit(51).lean();
  return { runs: rows.slice(0, 50).map((r) => viewRun(r, actor)), more: rows.length > 50 };
}

/** Does the failed steps of a run again. */
export async function runAgain(orgId: string, actor: GrantActor, id: string) {
  const run = isId(id) ? await AutomationRun.findOne({ _id: id, taskflowOrganizationId: orgId }) : null;
  if (!run) throw new ApiError(404, 'Run not found');
  if (run.status !== 'failed') throw new ApiError(409, 'Only a failed run can be run again');
  const a = await find(orgId, String(run.automationId));
  if (!a.enabled) throw new ApiError(409, 'Turn the automation on first');
  await assertCanUseIdentity(orgId, actor, a.identityId);
  const gate = run.steps.findIndex((s) => s.type === 'approval' && s.status === 'failed');
  run.steps.forEach((s, i) => {
    if (s.status === 'failed' || (gate >= 0 && i > gate && s.status === 'skipped')) Object.assign(s, { status: 'pending', attempts: 0, message: undefined, firstTriedAt: undefined });
    // What is set up now counts, so a mistake in a step can be put right first.
    const now = a.actions.find((x) => x.id === s.id && x.type === s.type);
    if (now && s.status === 'pending') s.params = now.params;
  });
  run.markModified('steps');
  Object.assign(run, { status: 'queued', nextAt: new Date(), finishedAt: undefined });
  await run.save();
  logAudit({ userId: actor.id, action: 'automation.run_again', resourceType: 'automation', resourceId: String(a._id), meta: { runId: id } });
  await processRun(id);
  return viewRun((await AutomationRun.findById(id).lean())!, actor);
}

// ── Limits ───────────────────────────────────────────────────────────────────

export const getSettings = (orgId: string) => limitsOf(orgId);
export async function saveSettings(orgId: string, actor: GrantActor, input: Record<string, unknown>) {
  const set: Record<string, number> = {};
  for (const [k, label] of [['maxRunsPerHour', 'Runs per hour'], ['maxRunsPerAutomationPerHour', 'Runs per hour for one automation']] as const) {
    if (input[k] === undefined) continue;
    const n = Number(input[k]);
    if (!Number.isInteger(n) || n < 1 || n > 10_000) throw new ApiError(400, `${label} must be a whole number from 1 to 10000`);
    set[k] = n;
  }
  await AutomationSettings.updateOne({ taskflowOrganizationId: orgId }, { $set: set }, { upsert: true });
  logAudit({ userId: actor.id, action: 'automation.settings', resourceType: 'automation', meta: set });
  return limitsOf(orgId);
}
