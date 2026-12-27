import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { escapeRegex } from '../../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { nextWorkspaceNumber } from '../../billing/workspaceNumber';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { Project } from '../../projects/project.model';
import { CrmContract } from '../../crm/models/crmContract.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { Asset } from '../models/asset.model';
import { MonitorApp, MonitorEnvironment } from '../../monitor/monitor.models';
import {
  CI_LIFECYCLE,
  CI_RELATION_KINDS,
  CmdbCi,
  CmdbCiEvent,
  CmdbCiType,
  CmdbRelation,
  type CiLifecycle,
  type CiRelationKind,
  type ICmdbCi,
} from './cmdb.models';
import { cleanAttributes, cleanFieldDefs, expiryFrom, keyFromName, STARTER_CI_TYPES } from './cmdbFields';
import { downstreamOf, makesCycle, upstreamOf, type Edge } from './cmdbGraph';

type Ws = string | null | undefined;
const OPEN_TICKET = ['open', 'pending', 'in_progress'];

function oidOrNull(v: unknown): mongoose.Types.ObjectId | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (!mongoose.Types.ObjectId.isValid(String(v))) throw new ApiError(400, `Not a valid id: ${String(v)}`);
  return new mongoose.Types.ObjectId(String(v));
}

function oidList(v: unknown): mongoose.Types.ObjectId[] {
  if (v === null || v === undefined || v === '') return [];
  const list = Array.isArray(v) ? v : String(v).split(',');
  return [...new Set(list.map((x) => String(x).trim()).filter(Boolean))].map((x) => oidOrNull(x) as mongoose.Types.ObjectId);
}

/** Every id must belong to this workspace; returns the cleaned list. */
async function inWorkspace(model: mongoose.Model<any>, orgOid: mongoose.Types.ObjectId, ids: mongoose.Types.ObjectId[], label: string, orgField = 'taskflowOrganizationId') {
  if (!ids.length) return ids;
  const found = await model.countDocuments({ _id: { $in: ids }, [orgField]: orgOid });
  if (found !== ids.length) throw new ApiError(400, `${label} is not in this workspace`);
  return ids;
}

export async function recordCiEvent(
  orgOid: mongoose.Types.ObjectId,
  ciId: mongoose.Types.ObjectId | string,
  e: { kind: string; summary: string; changes?: Array<{ field: string; from?: unknown; to?: unknown }>; refType?: string; refId?: unknown; actorId?: string | null; at?: Date }
) {
  await CmdbCiEvent.create({
    taskflowOrganizationId: orgOid,
    ciId,
    kind: e.kind,
    summary: e.summary.slice(0, 500),
    changes: e.changes?.length ? e.changes : undefined,
    refType: e.refType,
    refId: e.refId && mongoose.Types.ObjectId.isValid(String(e.refId)) ? String(e.refId) : undefined,
    actorId: e.actorId && mongoose.Types.ObjectId.isValid(e.actorId) ? e.actorId : undefined,
    at: e.at ?? new Date(),
  });
}

// ── Types ──────────────────────────────────────────────────────────────────

/** Gives a workspace the starter types the first time anyone opens the CMDB. */
export async function ensureStarterTypes(orgOid: mongoose.Types.ObjectId) {
  if (await CmdbCiType.exists({ taskflowOrganizationId: orgOid })) return;
  try {
    await CmdbCiType.insertMany(
      STARTER_CI_TYPES.map((t) => ({ ...t, taskflowOrganizationId: orgOid, builtIn: true })),
      { ordered: false }
    );
  } catch (err) {
    // Another request seeded the same types at the same moment.
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

export async function listTypes(ws: Ws): Promise<Array<Record<string, unknown>>> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await ensureStarterTypes(orgOid);
  const [types, counts] = await Promise.all([
    CmdbCiType.find({ taskflowOrganizationId: orgOid }).sort({ name: 1 }).lean(),
    CmdbCi.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([{ $match: { taskflowOrganizationId: orgOid } }, { $group: { _id: '$typeId', n: { $sum: 1 } } }]),
  ]);
  const byType = new Map(counts.map((c) => [String(c._id), c.n]));
  return types.map((t) => ({ ...t, ciCount: byType.get(String(t._id)) ?? 0 }));
}

function cleanTypeInput(input: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  if ('name' in input) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new ApiError(400, 'Name is required');
    out.name = name;
  }
  if ('description' in input) out.description = String(input.description ?? '').trim() || undefined;
  if ('fields' in input) {
    try {
      out.fields = cleanFieldDefs(input.fields);
    } catch (err) {
      throw new ApiError(400, (err as Error).message);
    }
  }
  if ('expiryField' in input) out.expiryField = String(input.expiryField ?? '').trim() || undefined;
  return out;
}

function checkExpiryField(fields: Array<{ key: string; type: string }>, expiryField: unknown) {
  if (!expiryField) return;
  const f = fields.find((x) => x.key === expiryField);
  if (!f || f.type !== 'date') throw new ApiError(400, 'The expiry field must be one of this type\'s date fields');
}

export async function createType(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await ensureStarterTypes(orgOid);
  const data = cleanTypeInput({ fields: [], ...input });
  if (!data.name) throw new ApiError(400, 'Name is required');
  const key = String(input.key ?? '').trim() || keyFromName(String(data.name));
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) throw new ApiError(400, 'Key must start with a letter and use lower-case letters, numbers or _');
  checkExpiryField(data.fields as Array<{ key: string; type: string }>, data.expiryField);
  try {
    return (await CmdbCiType.create({ ...data, key, taskflowOrganizationId: orgOid, builtIn: false, createdBy: oidOrNull(userId) })).toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'A type with this key already exists');
    throw err;
  }
}

export async function updateType(ws: Ws, id: string, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const type = await CmdbCiType.findOne({ _id: oidOrNull(id), taskflowOrganizationId: orgOid });
  if (!type) throw new ApiError(404, 'Type not found');
  const data = cleanTypeInput(input);
  const fields = (data.fields ?? type.fields) as Array<{ key: string; type: string }>;
  checkExpiryField(fields, 'expiryField' in data ? data.expiryField : type.expiryField);
  Object.assign(type, data);
  await type.save();
  // Values for removed fields stay on the CIs (nothing is lost) but are no longer shown or checked.
  return type.toObject();
}

export async function deleteType(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const type = await CmdbCiType.findOne({ _id: oidOrNull(id), taskflowOrganizationId: orgOid });
  if (!type) throw new ApiError(404, 'Type not found');
  const used = await CmdbCi.countDocuments({ taskflowOrganizationId: orgOid, typeId: type._id });
  if (used) throw new ApiError(409, `${used} configuration item${used === 1 ? ' uses' : 's use'} this type. Move or delete them first.`);
  await type.deleteOne();
  return { deleted: true };
}

// ── Configuration items ────────────────────────────────────────────────────

export async function listCis(ws: Ws, q: Record<string, string | undefined> = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await ensureStarterTypes(orgOid);
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (q.type) filter.typeKey = q.type;
  if (q.lifecycle) filter.lifecycle = q.lifecycle;
  else if (q.includeRetired !== 'true') filter.lifecycle = { $ne: 'retired' };
  if (q.ownerTeamId) filter.ownerTeamId = oidOrNull(q.ownerTeamId);
  if (q.customerOrgId) filter.customerOrgIds = oidOrNull(q.customerOrgId);
  if (q.assetId) filter.assetId = oidOrNull(q.assetId);
  if (q.search) {
    const re = new RegExp(escapeRegex(q.search), 'i');
    filter.$or = [{ name: re }, { ciKey: re }, { hostname: re }];
  }
  return CmdbCi.find(filter)
    .populate('ownerTeamId', 'name')
    .populate('assetId', 'assetTag name')
    .populate('customerOrgIds', 'name')
    .sort({ name: 1 })
    .limit(Math.min(Number(q.limit) || 500, 1000))
    .lean();
}

async function loadCi(orgOid: mongoose.Types.ObjectId, id: string) {
  const ci = await CmdbCi.findOne({ _id: oidOrNull(id), taskflowOrganizationId: orgOid });
  if (!ci) throw new ApiError(404, 'Configuration item not found');
  return ci;
}

const TRACKED = ['name', 'lifecycle', 'environment', 'ownerTeamId', 'assetId', 'customerOrgIds', 'projectIds', 'hostname', 'notes', 'monitorAppIds', 'monitorEnvironmentIds', 'autoIncident'] as const;

async function applyCiInput(orgOid: mongoose.Types.ObjectId, ci: ICmdbCi, input: Record<string, unknown>, isNew: boolean) {
  if (isNew || 'typeId' in input) {
    const type = await CmdbCiType.findOne({ _id: oidOrNull(input.typeId), taskflowOrganizationId: orgOid }).lean();
    if (!type) throw new ApiError(400, 'Pick a configuration item type');
    ci.typeId = type._id as mongoose.Types.ObjectId;
    ci.typeKey = type.key;
  }
  if ('name' in input || isNew) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new ApiError(400, 'Name is required');
    ci.name = name;
  }
  if ('lifecycle' in input) {
    const l = String(input.lifecycle ?? 'active') as CiLifecycle;
    if (!CI_LIFECYCLE.includes(l)) throw new ApiError(400, `Lifecycle must be one of: ${CI_LIFECYCLE.join(', ')}`);
    ci.lifecycle = l;
  }
  if ('environment' in input) ci.environment = String(input.environment ?? '').trim() || undefined;
  if ('hostname' in input) ci.hostname = String(input.hostname ?? '').trim().toLowerCase() || undefined;
  if ('notes' in input) ci.notes = String(input.notes ?? '').trim() || undefined;
  if ('ownerTeamId' in input) {
    const t = oidOrNull(input.ownerTeamId);
    if (t) await inWorkspace(ResourceTeam, orgOid, [t], 'Owner team');
    ci.ownerTeamId = t;
  }
  if ('assetId' in input) {
    const a = oidOrNull(input.assetId);
    if (a) await inWorkspace(Asset, orgOid, [a], 'Asset');
    ci.assetId = a;
  }
  if ('customerOrgIds' in input) {
    const ids = oidList(input.customerOrgIds);
    // Customer orgs belong to the workspace through their taskflow organization.
    await inWorkspace(CustomerOrg, orgOid, ids, 'A customer');
    ci.customerOrgIds = ids;
  }
  if ('projectIds' in input) {
    const ids = oidList(input.projectIds);
    await inWorkspace(Project, orgOid, ids, 'A project');
    ci.projectIds = ids;
  }
  // Monitor apps and environments mapped to this item, and whether their trouble opens an incident (AUT-208).
  if ('monitorAppIds' in input) {
    const ids = oidList(input.monitorAppIds);
    await inWorkspace(MonitorApp, orgOid, ids, 'A Monitor app');
    ci.monitorAppIds = ids;
  }
  if ('monitorEnvironmentIds' in input) {
    const ids = oidList(input.monitorEnvironmentIds);
    await inWorkspace(MonitorEnvironment, orgOid, ids, 'A Monitor environment');
    ci.monitorEnvironmentIds = ids;
  }
  if ('autoIncident' in input) ci.autoIncident = input.autoIncident === true || input.autoIncident === 'true';
  if (isNew || 'attributes' in input || 'typeId' in input) {
    const type = await CmdbCiType.findById(ci.typeId).lean();
    const merged = { ...(isNew ? {} : (ci.attributes ?? {})), ...((input.attributes as Record<string, unknown>) ?? {}) };
    const { values, errors } = cleanAttributes(type?.fields ?? [], merged);
    if (errors.length) throw new ApiError(400, errors.join('; '));
    // Keep values of fields the type no longer has, so editing a type never loses data.
    const kept = Object.fromEntries(Object.entries(ci.attributes ?? {}).filter(([k]) => !(type?.fields ?? []).some((f) => f.key === k)));
    ci.attributes = { ...(isNew ? {} : kept), ...values };
    ci.markModified('attributes');
    ci.expiresOn = expiryFrom(type?.expiryField, values);
    // A server or VM's hostname can sit in its fields too.
    if (!ci.hostname && typeof values.hostname === 'string') ci.hostname = values.hostname.toLowerCase();
  }
}

function snapshot(ci: ICmdbCi): Record<string, unknown> {
  const o = ci.toObject() as Record<string, unknown>;
  const pick: Record<string, unknown> = {};
  for (const k of [...TRACKED, 'typeKey']) {
    const v = o[k];
    pick[k] = Array.isArray(v) ? v.map(String).sort().join(',') : v instanceof mongoose.Types.ObjectId ? String(v) : v;
  }
  for (const [k, v] of Object.entries((o.attributes as Record<string, unknown>) ?? {})) pick[`attributes.${k}`] = v;
  return pick;
}

/** Values of secret-reference fields are shown as set or not set in history, never the reference. */
async function secretKeys(typeId: mongoose.Types.ObjectId): Promise<Set<string>> {
  const t = await CmdbCiType.findById(typeId).select('fields').lean();
  return new Set((t?.fields ?? []).filter((f) => f.type === 'secret_ref').map((f) => `attributes.${f.key}`));
}

export async function createCi(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await ensureStarterTypes(orgOid);
  const ci = new CmdbCi({ taskflowOrganizationId: orgOid, createdBy: oidOrNull(userId), lifecycle: 'active' });
  await applyCiInput(orgOid, ci, input, true);
  ci.ciKey = await nextWorkspaceNumber(orgOid, { model: CmdbCi, field: 'ciKey', kind: 'cmdb_ci', prefix: 'CI-', padding: 4, label: 'configuration item key' });
  await ci.save();
  await recordCiEvent(orgOid, ci._id as mongoose.Types.ObjectId, { kind: 'created', summary: `Created ${ci.ciKey} ${ci.name}`, actorId: userId });
  return ci.toObject();
}

export async function updateCi(ws: Ws, id: string, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const ci = await loadCi(orgOid, id);
  const before = snapshot(ci);
  await applyCiInput(orgOid, ci, input, false);
  const after = snapshot(ci);
  const secrets = await secretKeys(ci.typeId);
  const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null))
    .map((field) => (secrets.has(field) ? { field, from: before[field] ? 'set' : 'not set', to: after[field] ? 'set' : 'not set' } : { field, from: before[field], to: after[field] }));
  await ci.save();
  if (changes.length) {
    await recordCiEvent(orgOid, ci._id as mongoose.Types.ObjectId, { kind: 'updated', summary: `Changed ${changes.map((c) => c.field.replace('attributes.', '')).join(', ')}`, changes, actorId: userId });
  }
  return ci.toObject();
}

export async function deleteCi(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const ci = await loadCi(orgOid, id);
  await CmdbRelation.deleteMany({ taskflowOrganizationId: orgOid, $or: [{ fromCiId: ci._id }, { toCiId: ci._id }] });
  await CmdbCiEvent.deleteMany({ taskflowOrganizationId: orgOid, ciId: ci._id });
  await ci.deleteOne();
  return { deleted: true };
}

// ── Relations ──────────────────────────────────────────────────────────────

async function workspaceEdges(orgOid: mongoose.Types.ObjectId): Promise<Edge[]> {
  const rows = await CmdbRelation.find({ taskflowOrganizationId: orgOid }).select('fromCiId toCiId kind').limit(20000).lean();
  return rows.map((r) => ({ from: String(r.fromCiId), to: String(r.toCiId), kind: r.kind }));
}

export async function addRelation(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const kind = String(input.kind ?? '') as CiRelationKind;
  if (!CI_RELATION_KINDS.includes(kind)) throw new ApiError(400, `Relation must be one of: ${CI_RELATION_KINDS.join(', ')}`);
  const from = await loadCi(orgOid, String(input.fromCiId ?? ''));
  const to = await loadCi(orgOid, String(input.toCiId ?? ''));
  if (makesCycle(await workspaceEdges(orgOid), { from: String(from._id), to: String(to._id), kind })) {
    throw new ApiError(400, `${from.name} ${kind.replace('_', ' ')} ${to.name} would make a loop, where an item ends up relying on itself`);
  }
  try {
    const rel = await CmdbRelation.create({ taskflowOrganizationId: orgOid, fromCiId: from._id, toCiId: to._id, kind, note: String(input.note ?? '').trim() || undefined, createdBy: oidOrNull(userId) });
    const summary = `${from.name} ${kind.replace('_', ' ')} ${to.name}`;
    await recordCiEvent(orgOid, from._id as mongoose.Types.ObjectId, { kind: 'relation_added', summary, actorId: userId });
    await recordCiEvent(orgOid, to._id as mongoose.Types.ObjectId, { kind: 'relation_added', summary, actorId: userId });
    return rel.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'These items already have this relation');
    throw err;
  }
}

export async function removeRelation(ws: Ws, id: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const rel = await CmdbRelation.findOneAndDelete({ _id: oidOrNull(id), taskflowOrganizationId: orgOid });
  if (!rel) throw new ApiError(404, 'Relation not found');
  const names = await CmdbCi.find({ _id: { $in: [rel.fromCiId, rel.toCiId] } }).select('name').lean();
  const name = (oid: mongoose.Types.ObjectId) => names.find((n) => String(n._id) === String(oid))?.name ?? 'a removed item';
  const summary = `Removed: ${name(rel.fromCiId)} ${rel.kind.replace('_', ' ')} ${name(rel.toCiId)}`;
  for (const ciId of [rel.fromCiId, rel.toCiId]) await recordCiEvent(orgOid, ciId, { kind: 'relation_removed', summary, actorId: userId });
  return { deleted: true };
}

// ── One CI, its graph and its impact ───────────────────────────────────────

export async function getCi(ws: Ws, id: string): Promise<Record<string, unknown>> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const ci = await CmdbCi.findOne({ _id: oidOrNull(id), taskflowOrganizationId: orgOid })
    .populate('ownerTeamId', 'name')
    .populate('assetId', 'assetTag name status warrantyExpiry')
    .populate('customerOrgIds', 'name')
    .populate('projectIds', 'name key')
    .lean();
  if (!ci) throw new ApiError(404, 'Configuration item not found');
  const [type, rels, events] = await Promise.all([
    CmdbCiType.findById(ci.typeId).lean(),
    CmdbRelation.find({ taskflowOrganizationId: orgOid, $or: [{ fromCiId: ci._id }, { toCiId: ci._id }] }).lean(),
    CmdbCiEvent.find({ taskflowOrganizationId: orgOid, ciId: ci._id }).sort({ at: -1 }).limit(100).populate('actorId', 'name').lean(),
  ]);
  const otherIds = rels.map((r) => (String(r.fromCiId) === String(ci._id) ? r.toCiId : r.fromCiId));
  const others = await CmdbCi.find({ _id: { $in: otherIds } }).select('ciKey name typeKey lifecycle').lean();
  const byId = new Map(others.map((o) => [String(o._id), o]));
  const relations = rels.map((r) => {
    const out = String(r.fromCiId) === String(ci._id);
    return { _id: String(r._id), kind: r.kind, direction: out ? 'out' : 'in', note: r.note, other: byId.get(String(out ? r.toCiId : r.fromCiId)) ?? null };
  });
  // Secret references are shown masked; the reference itself never leaves the server in lists or history.
  const secret = new Set((type?.fields ?? []).filter((f) => f.type === 'secret_ref').map((f) => f.key));
  const attributes = Object.fromEntries(Object.entries(ci.attributes ?? {}).map(([k, v]) => [k, secret.has(k) && v ? maskRef(String(v)) : v]));
  return { ...ci, attributes, type, relations, history: events };
}

function maskRef(ref: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(ref);
  return `${m ? m[1] : ''}••••${ref.slice(-4)}`;
}

/**
 * What breaks when this CI fails, and what it relies on (AUT-207). Downstream CIs bring in their customers, those
 * customers' active contracts with their SLA, their projects, and open tickets for those customers or raised on them.
 */
export async function getImpact(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const ci = await loadCi(orgOid, id);
  const edges = await workspaceEdges(orgOid);
  const down = downstreamOf(String(ci._id), edges);
  const up = upstreamOf(String(ci._id), edges);
  const ids = [...new Set([String(ci._id), ...down.map((d) => d.id), ...up.map((u) => u.id)])];
  const cis = await CmdbCi.find({ _id: { $in: ids }, taskflowOrganizationId: orgOid }).select('ciKey name typeKey lifecycle environment customerOrgIds projectIds ownerTeamId').lean();
  const byId = new Map(cis.map((c) => [String(c._id), c]));
  const row = (n: { id: string; depth: number; via: string }) => {
    const c = byId.get(n.id);
    return c ? { _id: n.id, ciKey: c.ciKey, name: c.name, typeKey: c.typeKey, lifecycle: c.lifecycle, depth: n.depth, via: byId.get(n.via)?.name ?? null } : null;
  };
  const affected = [String(ci._id), ...down.map((d) => d.id)].map((x) => byId.get(x)).filter(Boolean) as typeof cis;
  const customerIds = [...new Set(affected.flatMap((c) => (c.customerOrgIds ?? []).map(String)))];
  const projectIds = [...new Set(affected.flatMap((c) => (c.projectIds ?? []).map(String)))];
  const [customers, contracts, projects, tickets] = await Promise.all([
    CustomerOrg.find({ _id: { $in: customerIds }, taskflowOrganizationId: orgOid }).select('name').lean(),
    CrmContract.find({ taskflowOrganizationId: orgOid, customerOrgId: { $in: customerIds }, status: 'active' }).select('title customerOrgId slaPolicyId endDate').lean(),
    Project.find({ _id: { $in: projectIds }, taskflowOrganizationId: orgOid }).select('name key').lean(),
    ServiceTicket.find({
      taskflowOrganizationId: orgOid,
      status: { $in: OPEN_TICKET },
      // Tickets from the affected customers, and tickets raised on the affected items themselves (AUT-208).
      $or: [{ customerOrgId: { $in: customerIds } }, { affectedCiIds: { $in: affected.map((c) => c._id) } }],
    })
      .select('subject status priority customerOrgId affectedCiIds isIncident parentTicketId createdAt')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean(),
  ]);
  const slaIds = [...new Set(contracts.map((c) => c.slaPolicyId).filter(Boolean).map(String))];
  const slas = slaIds.length ? await SlaPolicy.find({ _id: { $in: slaIds } }).select('name').lean() : [];
  const slaName = new Map(slas.map((s) => [String(s._id), s.name]));
  return {
    ci: { _id: String(ci._id), ciKey: ci.ciKey, name: ci.name, typeKey: ci.typeKey },
    downstream: down.map(row).filter(Boolean),
    upstream: up.map(row).filter(Boolean),
    customers: customers.map((c) => ({
      _id: String(c._id),
      name: c.name,
      contracts: contracts
        .filter((k) => String(k.customerOrgId) === String(c._id))
        .map((k) => ({ _id: String(k._id), title: k.title, endDate: k.endDate, sla: k.slaPolicyId ? slaName.get(String(k.slaPolicyId)) ?? null : null })),
    })),
    projects,
    openTickets: tickets,
    edges: edges.filter((e) => ids.includes(e.from) && ids.includes(e.to)),
  };
}

/** Names for the pickers on the CMDB form, so people who see the CMDB can pick without CRM or project rights. */
export async function pickers(ws: Ws): Promise<Record<string, unknown>> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const [customers, projects, teams, assets, monitorApps, monitorEnvironments] = await Promise.all([
    CustomerOrg.find({ taskflowOrganizationId: orgOid }).select('name').sort({ name: 1 }).limit(2000).lean(),
    Project.find({ taskflowOrganizationId: orgOid, archivedAt: null }).select('name key environments.name').sort({ name: 1 }).limit(2000).lean(),
    ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name').sort({ name: 1 }).lean(),
    Asset.find({ taskflowOrganizationId: orgOid, status: { $ne: 'retired' } }).select('assetTag name category').sort({ assetTag: 1 }).limit(5000).lean(),
    MonitorApp.find({ taskflowOrganizationId: orgOid, revokedAt: null }).select('name kind environmentId').sort({ name: 1 }).lean(),
    MonitorEnvironment.find({ taskflowOrganizationId: orgOid }).select('name projectId').sort({ name: 1 }).lean(),
  ]);
  const environments = [...new Set(projects.flatMap((p) => ((p as { environments?: Array<{ name?: string }> }).environments ?? []).map((e) => e.name).filter(Boolean)))].sort();
  return { customers, projects: projects.map((p) => ({ _id: p._id, name: p.name, key: p.key })), teams, assets, environments, monitorApps, monitorEnvironments };
}
