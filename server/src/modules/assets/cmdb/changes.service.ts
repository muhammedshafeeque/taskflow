import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { nextWorkspaceNumber } from '../../billing/workspaceNumber';
import { logAudit } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { canDecideRecord, cancelForRecord, decideForRecord, findOpenRequest, isApprovalChainEnabled, submitForApproval } from '../../approvals/approvals.service';
import { CmdbCi } from './cmdb.models';
import { getImpact, recordCiEvent } from './cmdb.service';
import {
  CHANGE_RESULTS,
  CHANGE_RISKS,
  CHANGE_TYPES,
  CmdbChange,
  CmdbChangeSettings,
  CmdbChangeTemplate,
  type ChangeResult,
  type ChangeRisk,
  type ChangeType,
  type ICmdbChange,
} from './changes.models';
import { CHANGE_FLOW, freezeHits, incidentWindow, overlaps, riskAmount, suggestRisk } from './changeMath';

/** Change requests on configuration items (AUT-209). */

type Ws = string | null | undefined;
type Actor = { userId: string; name?: string; permissions?: string[] };
const ACTIVE = ['pending_approval', 'approved', 'in_progress'];

const oid = (v: unknown) => (v && mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : undefined);
const text = (v: unknown, max = 20000) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max) || undefined);
function date(v: unknown, label: string): Date | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a valid date and time`);
  return d;
}

// ── Settings and templates ───────────────────────────────────────────────

export async function getSettings(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const s = await CmdbChangeSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  return { freezePeriods: s?.freezePeriods ?? [], incidentWindowHours: s?.incidentWindowHours ?? 24 };
}

export async function updateSettings(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const $set: Record<string, unknown> = {};
  if ('freezePeriods' in input) {
    if (!Array.isArray(input.freezePeriods)) throw new ApiError(400, 'Freeze periods must be a list');
    $set.freezePeriods = input.freezePeriods.map((raw, i) => {
      const f = (raw ?? {}) as Record<string, unknown>;
      const start = date(f.start, `Freeze ${i + 1} start`);
      const end = date(f.end, `Freeze ${i + 1} end`);
      if (!start || !end || end <= start) throw new ApiError(400, `Freeze ${i + 1} needs a start before its end`);
      return { name: text(f.name, 100) ?? `Freeze ${i + 1}`, start, end };
    });
  }
  if ('incidentWindowHours' in input) {
    const h = Number(input.incidentWindowHours);
    if (!Number.isInteger(h) || h < 1 || h > 720) throw new ApiError(400, 'Hours after a change must be a whole number from 1 to 720');
    $set.incidentWindowHours = h;
  }
  await CmdbChangeSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set, $setOnInsert: { taskflowOrganizationId: orgOid } }, { upsert: true });
  logAudit({ userId, action: 'cmdb.change.settings', resourceType: 'cmdb_change_settings', resourceId: String(orgOid), meta: { workspaceId: String(orgOid), ...$set } });
  return getSettings(ws);
}

export async function listTemplates(ws: Ws) {
  return CmdbChangeTemplate.find({ taskflowOrganizationId: toOrgOid(requireWorkspaceId(ws)) }).sort({ name: 1 }).lean();
}

export async function saveTemplate(ws: Ws, id: string | null, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const data: Record<string, unknown> = {};
  for (const k of ['description', 'plan', 'testPlan', 'rollbackPlan'] as const) if (k in input) data[k] = text(input[k]);
  if ('name' in input || !id) {
    const name = text(input.name, 200);
    if (!name) throw new ApiError(400, 'Name is required');
    data.name = name;
  }
  if ('ciTypeKeys' in input) data.ciTypeKeys = (Array.isArray(input.ciTypeKeys) ? input.ciTypeKeys : []).map(String).filter(Boolean);
  if ('active' in input) data.active = input.active !== false;
  if (!id) {
    if (!data.rollbackPlan) throw new ApiError(400, 'A standard change template needs a rollback plan');
    return (await CmdbChangeTemplate.create({ ...data, taskflowOrganizationId: orgOid, createdBy: oid(userId) })).toObject();
  }
  const t = await CmdbChangeTemplate.findOneAndUpdate({ _id: oid(id), taskflowOrganizationId: orgOid }, { $set: data }, { new: true }).lean();
  if (!t) throw new ApiError(404, 'Template not found');
  return t;
}

// ── Changes ──────────────────────────────────────────────────────────────

async function loadChange(orgOid: mongoose.Types.ObjectId, id: string) {
  const c = await CmdbChange.findOne({ _id: oid(id), taskflowOrganizationId: orgOid });
  if (!c) throw new ApiError(404, 'Change not found');
  return c;
}

/** What the impact view says about the change's items, joined up. */
async function impactOf(ws: Ws, ciIds: mongoose.Types.ObjectId[]) {
  const items = new Set<string>();
  const customers = new Map<string, string>();
  const tickets = new Set<string>();
  for (const id of ciIds) {
    const im = await getImpact(ws, String(id));
    items.add(String(id));
    for (const d of im.downstream) if (d) items.add(d._id);
    for (const c of im.customers) customers.set(c._id, c.name);
    for (const t of im.openTickets) tickets.add(String(t._id));
  }
  return { items: items.size, customers: customers.size, customerNames: [...customers.values()], openTickets: tickets.size };
}

async function applyInput(ws: Ws, orgOid: mongoose.Types.ObjectId, c: ICmdbChange, input: Record<string, unknown>) {
  if ('title' in input || !c.title) {
    const t = text(input.title, 300);
    if (!t) throw new ApiError(400, 'Title is required');
    c.title = t;
  }
  for (const k of ['description', 'plan', 'testPlan', 'rollbackPlan'] as const) if (k in input) c[k] = text(input[k]);
  if ('type' in input) {
    const t = String(input.type) as ChangeType;
    if (!CHANGE_TYPES.includes(t)) throw new ApiError(400, `Type must be one of: ${CHANGE_TYPES.join(', ')}`);
    c.type = t;
  }
  if ('templateId' in input) {
    const tid = oid(input.templateId);
    if (tid) {
      const t = await CmdbChangeTemplate.findOne({ _id: tid, taskflowOrganizationId: orgOid, active: true }).lean();
      if (!t) throw new ApiError(400, 'That standard change template is not available');
      c.templateId = tid;
      // A template fills the plans it has where the change has none.
      c.plan ??= t.plan;
      c.testPlan ??= t.testPlan;
      c.rollbackPlan ??= t.rollbackPlan;
    } else c.templateId = undefined;
  }
  if ('risk' in input) {
    const r = String(input.risk) as ChangeRisk;
    if (!CHANGE_RISKS.includes(r)) throw new ApiError(400, `Risk must be one of: ${CHANGE_RISKS.join(', ')}`);
    c.risk = r;
  }
  if ('plannedStart' in input) c.plannedStart = date(input.plannedStart, 'Planned start');
  if ('plannedEnd' in input) c.plannedEnd = date(input.plannedEnd, 'Planned end');
  if (c.plannedStart && c.plannedEnd && c.plannedEnd <= c.plannedStart) throw new ApiError(400, 'The planned end must be after the planned start');
  if ('implementerId' in input) c.implementerId = oid(input.implementerId);
  if ('ciIds' in input) {
    const list = [...new Set((Array.isArray(input.ciIds) ? input.ciIds : String(input.ciIds ?? '').split(',')).map(String).filter(Boolean))];
    const ids = list.map((x) => oid(x)).filter(Boolean) as mongoose.Types.ObjectId[];
    if (ids.length !== list.length || (ids.length && (await CmdbCi.countDocuments({ _id: { $in: ids }, taskflowOrganizationId: orgOid })) !== ids.length)) {
      throw new ApiError(400, 'An affected item is not in this workspace');
    }
    c.ciIds = ids;
    c.impactSummary = ids.length ? await impactOf(ws, ids) : undefined;
  }
}

export async function listChanges(ws: Ws, q: Record<string, string | undefined> = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (q.status) filter.status = q.status;
  if (q.ciId && oid(q.ciId)) filter.ciIds = oid(q.ciId);
  if (q.from || q.to) {
    filter.plannedEnd = { $gte: date(q.from, 'From') ?? new Date(0) };
    filter.plannedStart = { $lte: date(q.to, 'To') ?? new Date(8.64e15) };
  }
  return CmdbChange.find(filter)
    .populate('ciIds', 'ciKey name')
    .populate('requestedBy', 'name')
    .populate('implementerId', 'name')
    .sort({ plannedStart: -1, createdAt: -1 })
    .limit(500)
    .lean();
}

/** Other active changes on the same items whose windows overlap. A warning, not a block. */
async function conflictsFor(orgOid: mongoose.Types.ObjectId, c: Pick<ICmdbChange, '_id' | 'ciIds' | 'plannedStart' | 'plannedEnd'>) {
  if (!c.plannedStart || !c.plannedEnd || !c.ciIds?.length) return [];
  const others = await CmdbChange.find({
    taskflowOrganizationId: orgOid,
    _id: { $ne: c._id },
    status: { $in: ACTIVE },
    ciIds: { $in: c.ciIds },
    plannedStart: { $lt: c.plannedEnd },
    plannedEnd: { $gt: c.plannedStart },
  })
    .select('changeKey title plannedStart plannedEnd status')
    .lean();
  return others.map((o) => ({ _id: String(o._id), changeKey: o.changeKey, title: o.title, plannedStart: o.plannedStart, plannedEnd: o.plannedEnd, status: o.status }));
}

/** Incidents and tickets on the change's items from its start until N hours after it ended: possibly caused by it. */
async function possiblyCaused(orgOid: mongoose.Types.ObjectId, c: ICmdbChange, hours: number) {
  const w = incidentWindow(c, hours);
  if (!w || !c.ciIds?.length || !['in_progress', 'closed'].includes(c.status)) return [];
  return ServiceTicket.find({ taskflowOrganizationId: orgOid, affectedCiIds: { $in: c.ciIds }, createdAt: { $gte: w.from, $lte: w.to } })
    .select('subject status priority isIncident createdAt')
    .sort({ createdAt: 1 })
    .limit(50)
    .lean();
}

export async function getChange(ws: Ws, id: string): Promise<Record<string, unknown>> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = await loadChange(orgOid, id);
  const settings = await getSettings(ws);
  const [conflicts, caused, open] = await Promise.all([
    conflictsFor(orgOid, c),
    possiblyCaused(orgOid, c, settings.incidentWindowHours),
    findOpenRequest(String(orgOid), 'change', String(c._id)),
  ]);
  const populated = await CmdbChange.findById(c._id).populate('ciIds', 'ciKey name typeKey').populate('requestedBy', 'name').populate('implementerId', 'name').populate('decidedBy', 'name').populate('templateId', 'name').lean();
  return {
    ...populated,
    conflicts,
    freezes: c.plannedStart && c.plannedEnd && c.type !== 'emergency' ? freezeHits({ start: c.plannedStart, end: c.plannedEnd }, settings.freezePeriods) : [],
    possiblyCaused: caused,
    approvalRequestId: open ? String(open._id) : null,
    suggestedRisk: c.impactSummary ? suggestRisk(c.impactSummary) : null,
  };
}

export async function createChange(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = new CmdbChange({ taskflowOrganizationId: orgOid, requestedBy: oid(userId), status: 'draft' });
  await applyInput(ws, orgOid, c, { ...input, title: input.title });
  if (!('risk' in input) && c.impactSummary) c.risk = suggestRisk(c.impactSummary);
  c.changeKey = await nextWorkspaceNumber(orgOid, { model: CmdbChange, field: 'changeKey', kind: 'cmdb_change', prefix: 'CHG-', padding: 4, label: 'change number' });
  await c.save();
  return getChange(ws, String(c._id));
}

export async function updateChange(ws: Ws, id: string, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = await loadChange(orgOid, id);
  if (!['draft', 'rejected'].includes(c.status)) throw new ApiError(409, `A change that is ${c.status.replace('_', ' ')} can't be edited. Cancel it and raise a new one.`);
  await applyInput(ws, orgOid, c, input);
  await c.save();
  return getChange(ws, id);
}

async function historyOnItems(orgOid: mongoose.Types.ObjectId, c: ICmdbChange, summary: string, actorId?: string) {
  for (const ciId of c.ciIds ?? []) {
    await recordCiEvent(orgOid, ciId, { kind: 'change', summary: `${c.changeKey} ${summary}`, refType: 'change', refId: c._id, actorId }).catch((err) => console.error('[cmdb] change history', err));
  }
}

/** Send for approval. Standard changes from a template are approved at once; others go through the chain or a second person. */
export async function submitChange(ws: Ws, id: string, actor: Actor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const c = await loadChange(orgOid, id);
  if (!CHANGE_FLOW.submit.from.includes(c.status)) throw new ApiError(409, `A change that is ${c.status.replace('_', ' ')} can't be sent for approval`);
  if (!c.ciIds?.length) throw new ApiError(400, 'Pick the items the change affects');
  if (!c.plannedStart || !c.plannedEnd) throw new ApiError(400, 'Give the planned window: when the change starts and ends');
  if (!c.rollbackPlan) throw new ApiError(400, 'Write the rollback plan: how the change is undone if it goes wrong');
  if (c.type !== 'emergency') {
    const hits = freezeHits({ start: c.plannedStart, end: c.plannedEnd }, (await getSettings(ws)).freezePeriods);
    if (hits.length) throw new ApiError(400, `The planned window falls in a freeze period (${hits.join(', ')}). Move it, or raise it as an emergency change.`);
  }
  // Refresh what the change touches, since items and customers may have changed since it was drafted.
  c.impactSummary = await impactOf(ws, c.ciIds);
  c.submittedAt = new Date();
  if (c.type === 'standard') {
    if (!c.templateId) throw new ApiError(400, 'A standard change must come from a pre-approved template');
    const t = await CmdbChangeTemplate.findOne({ _id: c.templateId, taskflowOrganizationId: orgOid, active: true }).lean();
    if (!t) throw new ApiError(400, 'The template for this standard change is no longer available');
    if (t.ciTypeKeys.length) {
      const wrong = await CmdbCi.find({ _id: { $in: c.ciIds }, typeKey: { $nin: t.ciTypeKeys } }).select('name').lean();
      if (wrong.length) throw new ApiError(400, `The template ${t.name} can't be used on ${wrong.map((w) => w.name).join(', ')}`);
    }
    c.status = 'approved';
    c.decidedAt = new Date();
    c.decisionNote = `Pre-approved standard change: ${t.name}`;
    await c.save();
    await historyOnItems(orgOid, c, `approved as a standard change: ${c.title}`, actor.userId);
    return getChange(ws, id);
  }
  c.status = 'pending_approval';
  await c.save();
  if (await isApprovalChainEnabled(orgId, 'change')) {
    // The chain sees risk as its amount (1 low, 2 medium, 3 high), so steps can apply only above a risk.
    await submitForApproval(orgId, 'change', id, actor.userId, { amount: riskAmount(c.risk) });
  }
  await historyOnItems(orgOid, c, `sent for approval: ${c.title}`, actor.userId);
  logAudit({ userId: actor.userId, action: 'cmdb.change.submitted', resourceType: 'cmdb_change', resourceId: id, meta: { workspaceId: orgId, risk: c.risk, type: c.type } });
  return getChange(ws, id);
}

/** Approve or reject: through the approval chain when it is on, otherwise by anyone who manages servers except the requester. */
export async function decideChange(ws: Ws, id: string, decisionRaw: unknown, noteRaw: unknown, actor: Actor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const c = await loadChange(orgOid, id);
  const decision = decisionRaw === 'approve' ? 'approve' : decisionRaw === 'reject' ? 'reject' : null;
  if (!decision) throw new ApiError(400, 'Decision must be approve or reject');
  const note = text(noteRaw, 1000);
  if (c.status !== 'pending_approval') throw new ApiError(409, `${c.changeKey} is not waiting for approval`);
  if (decision === 'reject' && !note) throw new ApiError(400, 'Give a reason for rejecting the change');
  if (String(c.requestedBy) === actor.userId) throw new ApiError(403, 'You raised this change, so someone else must approve it');
  if (await isApprovalChainEnabled(orgId, 'change')) {
    if (!(await canDecideRecord(orgId, 'change', id, actor.userId))) throw new ApiError(403, 'This change is waiting on another approver in its approval chain');
    await decideForRecord(orgId, 'change', id, actor, decision, note);
    if (note) await CmdbChange.updateOne({ _id: c._id }, { $set: { decisionNote: note } });
    return getChange(ws, id);
  }
  await applyChangeDecision(orgId, id, decision === 'approve' ? 'approved' : 'rejected', actor.userId, note);
  return getChange(ws, id);
}

/** Records the outcome, directly or when the approval chain finishes. */
export async function applyChangeDecision(orgId: string, id: string, outcome: 'approved' | 'rejected', userId: string, note?: string) {
  const orgOid = toOrgOid(orgId);
  const c = await CmdbChange.findOneAndUpdate(
    { _id: oid(id), taskflowOrganizationId: orgOid, status: 'pending_approval' },
    { $set: { status: outcome, decidedBy: oid(userId), decidedAt: new Date(), ...(note ? { decisionNote: note } : {}) } },
    { new: true }
  );
  if (!c) return;
  await historyOnItems(orgOid, c, `${outcome}: ${c.title}`, userId);
  logAudit({ userId, action: `cmdb.change.${outcome}`, resourceType: 'cmdb_change', resourceId: id, meta: { workspaceId: orgId, note } });
  const notify = [c.requestedBy, c.implementerId].filter(Boolean).map(String).filter((u) => u !== userId);
  for (const u of new Set(notify)) {
    void notifyUser({ userId: u, eventKey: 'system_alert', title: `Change ${outcome}: ${c.changeKey} ${c.title}`, body: note ?? '', link: `/assets/changes?change=${c._id}` }).catch(() => undefined);
  }
}

export async function startChange(ws: Ws, id: string, actor: Actor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = await loadChange(orgOid, id);
  if (!CHANGE_FLOW.start.from.includes(c.status)) throw new ApiError(409, `Only an approved change can start; ${c.changeKey} is ${c.status.replace('_', ' ')}`);
  c.status = 'in_progress';
  c.startedAt = new Date();
  await c.save();
  await historyOnItems(orgOid, c, `started: ${c.title}`, actor.userId);
  return getChange(ws, id);
}

export async function closeChange(ws: Ws, id: string, input: { result?: unknown; note?: unknown }, actor: Actor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = await loadChange(orgOid, id);
  if (!CHANGE_FLOW.close.from.includes(c.status)) throw new ApiError(409, `${c.changeKey} is ${c.status.replace('_', ' ')} and can't be closed`);
  const result = String(input.result ?? '') as ChangeResult;
  if (!CHANGE_RESULTS.includes(result)) throw new ApiError(400, `Result must be one of: ${CHANGE_RESULTS.join(', ')}`);
  c.status = 'closed';
  c.result = result;
  c.startedAt ??= c.plannedStart ?? new Date();
  c.closedAt = new Date();
  c.closeNote = text(input.note, 2000);
  await c.save();
  await historyOnItems(orgOid, c, `closed (${result.replace('_', ' ')}): ${c.title}`, actor.userId);
  return getChange(ws, id);
}

export async function cancelChange(ws: Ws, id: string, noteRaw: unknown, actor: Actor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const c = await loadChange(orgOid, id);
  if (!CHANGE_FLOW.cancel.from.includes(c.status)) throw new ApiError(409, `${c.changeKey} is ${c.status.replace('_', ' ')} and can't be cancelled`);
  const wasPending = c.status === 'pending_approval';
  c.status = 'cancelled';
  c.closeNote = text(noteRaw, 1000);
  await c.save();
  if (wasPending) await cancelForRecord(orgId, 'change', id, actor.userId, 'The change was cancelled');
  await historyOnItems(orgOid, c, `cancelled: ${c.title}`, actor.userId);
  return getChange(ws, id);
}

/** Changes planned in a range, with the freeze periods in it, for the change calendar. */
export async function calendar(ws: Ws, q: { from?: string; to?: string }) {
  const from = date(q.from, 'From') ?? new Date(Date.now() - 7 * 86400000);
  const to = date(q.to, 'To') ?? new Date(Date.now() + 60 * 86400000);
  const settings = await getSettings(ws);
  const changes = (await listChanges(ws, { from: from.toISOString(), to: to.toISOString() })).filter((c) => c.status !== 'cancelled');
  return {
    from,
    to,
    freezes: settings.freezePeriods.filter((f) => overlaps(f, { start: from, end: to })),
    changes,
  };
}
