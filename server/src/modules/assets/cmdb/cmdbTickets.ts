import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { User } from '../../auth/user.model';
import { CrmContact } from '../../crm/models/crmContact.model';
import { Asset } from '../models/asset.model';
import { CmdbCi, CmdbCiEvent } from './cmdb.models';
import { recordCiEvent } from './cmdb.service';
import { hostnamesInText, keysInText, reliability } from './cmdbReliability';

/** Links between tickets, Monitor and configuration items (AUT-208). */

type Ws = string | null | undefined;
const OPEN = ['open', 'pending', 'in_progress'];

function ids(v: unknown): mongoose.Types.ObjectId[] {
  if (v === null || v === undefined || v === '') return [];
  const list = Array.isArray(v) ? v : String(v).split(',');
  const out = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
  for (const x of out) if (!mongoose.Types.ObjectId.isValid(x)) throw new ApiError(400, `Not a valid id: ${x}`);
  return out.map((x) => new mongoose.Types.ObjectId(x));
}

/** Cleans the affected items sent with a ticket: every one must be in the workspace. */
export async function cleanAffected(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>): Promise<{ affectedCiIds?: mongoose.Types.ObjectId[]; affectedAssetIds?: mongoose.Types.ObjectId[] }> {
  const out: { affectedCiIds?: mongoose.Types.ObjectId[]; affectedAssetIds?: mongoose.Types.ObjectId[] } = {};
  if ('affectedCiIds' in input) {
    const list = ids(input.affectedCiIds);
    if (list.length && (await CmdbCi.countDocuments({ _id: { $in: list }, taskflowOrganizationId: orgOid })) !== list.length) throw new ApiError(400, 'An affected configuration item is not in this workspace');
    out.affectedCiIds = list;
  }
  if ('affectedAssetIds' in input) {
    const list = ids(input.affectedAssetIds);
    if (list.length && (await Asset.countDocuments({ _id: { $in: list }, taskflowOrganizationId: orgOid })) !== list.length) throw new ApiError(400, 'An affected asset is not in this workspace');
    out.affectedAssetIds = list;
  }
  return out;
}

/** Puts a ticket on the history of each item it newly names. */
export async function noteTicketOnItems(
  orgOid: mongoose.Types.ObjectId,
  ticket: { _id: unknown; subject: string; isIncident?: boolean },
  ciIds: mongoose.Types.ObjectId[] = [],
  actorId?: string | null
) {
  for (const ciId of ciIds) {
    await recordCiEvent(orgOid, ciId, {
      kind: ticket.isIncident ? 'incident' : 'ticket',
      summary: `${ticket.isIncident ? 'Incident' : 'Ticket'}: ${ticket.subject}`,
      refType: 'ticket',
      refId: ticket._id,
      actorId,
    }).catch((err) => console.error('[cmdb] ticket history', err));
  }
}

/** Items mentioned in an email by key, asset tag or hostname, for tickets made from email. */
export async function affectedFromText(orgOid: mongoose.Types.ObjectId, text: string) {
  const { ciKeys, assetTags } = keysInText(text);
  const hostRows = await CmdbCi.find({ taskflowOrganizationId: orgOid, lifecycle: { $ne: 'retired' }, hostname: { $exists: true, $ne: '' } }).select('hostname').limit(5000).lean();
  const hosts = hostnamesInText(text, hostRows.map((h) => String(h.hostname)));
  const [cis, assets] = await Promise.all([
    ciKeys.length || hosts.length ? CmdbCi.find({ taskflowOrganizationId: orgOid, $or: [{ ciKey: { $in: ciKeys } }, { hostname: { $in: hosts } }] }).select('_id').lean() : [],
    assetTags.length ? Asset.find({ taskflowOrganizationId: orgOid, assetTag: { $in: assetTags } }).select('_id').lean() : [],
  ]);
  return { affectedCiIds: cis.map((c) => c._id as mongoose.Types.ObjectId), affectedAssetIds: assets.map((a) => a._id as mongoose.Types.ObjectId) };
}

/** Suggestions for the ticket form: the requester's own devices and the customer's configuration items. */
export async function suggestAffected(ws: Ws, q: { requesterEmail?: string; contactId?: string; customerOrgId?: string; userId?: string; search?: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  let email = String(q.requesterEmail ?? '').trim().toLowerCase();
  let customerOrgId = q.customerOrgId && mongoose.Types.ObjectId.isValid(q.customerOrgId) ? q.customerOrgId : undefined;
  if (q.contactId && mongoose.Types.ObjectId.isValid(q.contactId)) {
    const c = await CrmContact.findOne({ _id: q.contactId, taskflowOrganizationId: orgOid }).select('email customerOrgId').lean();
    if (c?.email && !email) email = String(c.email).toLowerCase();
    if (c?.customerOrgId && !customerOrgId) customerOrgId = String(c.customerOrgId);
  }
  const user = q.userId && mongoose.Types.ObjectId.isValid(q.userId) ? { _id: q.userId } : email ? await User.findOne({ email }).select('_id').lean() : null;
  const term = String(q.search ?? '').trim();
  const re = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const [assets, cis, foundAssets, foundCis] = await Promise.all([
    user ? Asset.find({ taskflowOrganizationId: orgOid, assignedUserId: user._id, status: { $ne: 'retired' } }).select('assetTag name category').lean() : [],
    customerOrgId ? CmdbCi.find({ taskflowOrganizationId: orgOid, customerOrgIds: customerOrgId, lifecycle: { $ne: 'retired' } }).select('ciKey name typeKey').lean() : [],
    re ? Asset.find({ taskflowOrganizationId: orgOid, $or: [{ assetTag: re }, { name: re }, { serialNumber: re }] }).select('assetTag name category').limit(20).lean() : [],
    re ? CmdbCi.find({ taskflowOrganizationId: orgOid, $or: [{ ciKey: re }, { name: re }, { hostname: re }] }).select('ciKey name typeKey').limit(20).lean() : [],
  ]);
  // Suggested first: the requester's devices and the customer's items; then anything matching the search.
  return { assets, cis, search: { assets: foundAssets, cis: foundCis } };
}

/** Everything raised on one item, its incident figures, and its timeline (AUT-208). */
export async function itemTickets(ws: Ws, q: { ciId?: string; assetId?: string; days?: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (q.ciId && mongoose.Types.ObjectId.isValid(q.ciId)) filter.affectedCiIds = new mongoose.Types.ObjectId(q.ciId);
  else if (q.assetId && mongoose.Types.ObjectId.isValid(q.assetId)) filter.affectedAssetIds = new mongoose.Types.ObjectId(q.assetId);
  else throw new ApiError(400, 'Give a configuration item or an asset');
  const days = Math.min(Math.max(Number(q.days) || 365, 1), 3650);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const tickets = await ServiceTicket.find(filter)
    .select('subject status priority isIncident parentTicketId createdAt resolvedAt customerOrgId')
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();
  const inWindow = tickets.filter((t) => new Date(t.createdAt) >= since);
  // Incidents are tickets marked as incidents; an item with none counts each ticket not grouped under one.
  const incidents = inWindow.filter((t) => t.isIncident);
  const basis = incidents.length ? incidents : inWindow.filter((t) => !t.parentTicketId);
  return { tickets, days, reliability: reliability(basis) };
}

/** Items with the most tickets lately, for the assets dashboard (AUT-208). */
export async function frequentFlyers(orgOid: mongoose.Types.ObjectId, days = 90, limit = 8) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const group = async (field: 'affectedCiIds' | 'affectedAssetIds') =>
    ServiceTicket.aggregate<{ _id: mongoose.Types.ObjectId; tickets: number; open: number }>([
      { $match: { taskflowOrganizationId: orgOid, createdAt: { $gte: since }, [field]: { $exists: true, $ne: [] } } },
      { $unwind: `$${field}` },
      { $group: { _id: `$${field}`, tickets: { $sum: 1 }, open: { $sum: { $cond: [{ $in: ['$status', OPEN] }, 1, 0] } } } },
      { $sort: { tickets: -1 } },
      { $limit: limit },
    ]);
  const [ciRows, assetRows] = await Promise.all([group('affectedCiIds'), group('affectedAssetIds')]);
  const [cis, assets] = await Promise.all([
    CmdbCi.find({ _id: { $in: ciRows.map((r) => r._id) } }).select('ciKey name').lean(),
    Asset.find({ _id: { $in: assetRows.map((r) => r._id) } }).select('assetTag name').lean(),
  ]);
  const ciName = new Map(cis.map((c) => [String(c._id), `${c.ciKey} · ${c.name}`]));
  const assetName = new Map(assets.map((a) => [String(a._id), `${a.assetTag} · ${a.name}`]));
  return [
    ...ciRows.map((r) => ({ kind: 'ci' as const, _id: String(r._id), name: ciName.get(String(r._id)) ?? 'Removed item', tickets: r.tickets, open: r.open })),
    ...assetRows.map((r) => ({ kind: 'asset' as const, _id: String(r._id), name: assetName.get(String(r._id)) ?? 'Removed asset', tickets: r.tickets, open: r.open })),
  ]
    .sort((a, b) => b.tickets - a.tickets)
    .slice(0, limit);
}

/** The open incident on an item, if there is one. */
async function openIncident(orgOid: mongoose.Types.ObjectId, ciId: mongoose.Types.ObjectId) {
  return ServiceTicket.findOne({ taskflowOrganizationId: orgOid, isIncident: true, affectedCiIds: ciId, status: { $in: OPEN } }).sort({ createdAt: -1 });
}

async function createIncident(orgOid: mongoose.Types.ObjectId, ci: { _id: unknown; ciKey: string; name: string; customerOrgIds?: unknown[] }, subject: string, description: string, actorId: string | null, extra: Record<string, unknown> = {}) {
  const { createTicket } = await import('../../service-desk/tickets.service');
  const created = await createTicket(String(orgOid), { subject: subject.slice(0, 300), description, priority: 'high', queue: 'incidents', customerVisible: false, source: extra.source }, actorId ?? 'system');
  await ServiceTicket.updateOne({ _id: created._id }, { $set: { isIncident: true, affectedCiIds: [ci._id], ...(extra.incidentKey ? { incidentKey: extra.incidentKey } : {}) } });
  await noteTicketOnItems(orgOid, { _id: created._id, subject: created.subject, isIncident: true }, [ci._id as mongoose.Types.ObjectId], actorId);
  return ServiceTicket.findById(created._id);
}

/**
 * Groups open tickets on an item under one incident (AUT-208). Uses the item's open incident or opens one.
 * With a message, it is posted as a public reply on each grouped ticket, which goes to those customers the way any
 * reply does; the incident lists every customer the impact view shows as affected.
 */
export async function raiseMajorIncident(ws: Ws, ciId: string, input: { ticketIds?: unknown; subject?: unknown; message?: unknown }, actor: { id: string; name?: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.Types.ObjectId.isValid(ciId)) throw new ApiError(404, 'Configuration item not found');
  const ci = await CmdbCi.findOne({ _id: ciId, taskflowOrganizationId: orgOid }).lean();
  if (!ci) throw new ApiError(404, 'Configuration item not found');
  const childIds = ids(input.ticketIds);
  const children = await ServiceTicket.find({ _id: { $in: childIds }, taskflowOrganizationId: orgOid, status: { $in: OPEN } });
  if (children.length !== childIds.length) throw new ApiError(400, 'Only open tickets in this workspace can be grouped under an incident');

  const { getImpact } = await import('./cmdb.service');
  const impact = await getImpact(ws, ciId);
  const customerNames = impact.customers.map((c) => c.name);
  let incident = await openIncident(orgOid, ci._id as mongoose.Types.ObjectId);
  if (!incident) {
    const subject = String(input.subject ?? '').trim() || `Major incident: ${ci.name}`;
    const description = [
      `Incident on ${ci.ciKey} ${ci.name}.`,
      impact.downstream.length ? `Also affected: ${impact.downstream.map((d) => d!.name).join(', ')}.` : '',
      customerNames.length ? `Affected customers: ${customerNames.join(', ')}.` : 'No customers are recorded on the affected items.',
    ].filter(Boolean).join('\n');
    incident = await createIncident(orgOid, ci, subject, description, actor.id);
  }
  if (!incident) throw new ApiError(500, 'Could not open the incident');
  const incidentId = incident._id as mongoose.Types.ObjectId;
  const grouped = children.filter((c) => String(c._id) !== String(incidentId));
  await ServiceTicket.updateMany({ _id: { $in: grouped.map((c) => c._id) } }, { $set: { parentTicketId: incidentId }, $addToSet: { affectedCiIds: ci._id } });
  for (const c of grouped) await noteTicketOnItems(orgOid, { _id: c._id, subject: c.subject }, [ci._id as mongoose.Types.ObjectId], actor.id);

  const message = String(input.message ?? '').trim();
  let notified = 0;
  if (message) {
    const { addComment } = await import('../../service-desk/tickets.service');
    for (const c of grouped) {
      if (c.customerVisible === false) continue;
      await addComment(String(c._id), String(orgOid), { body: message, internal: false }, actor).catch((err) => console.error('[cmdb] incident update', err));
      notified++;
    }
  }
  await recordCiEvent(orgOid, ci._id as mongoose.Types.ObjectId, { kind: 'incident', summary: `Grouped ${grouped.length} ticket${grouped.length === 1 ? '' : 's'} under incident ${incident.subject}`, refType: 'ticket', refId: incidentId, actorId: actor.id });
  return { incidentId: String(incidentId), subject: incident.subject, grouped: grouped.length, notified, affectedCustomers: customerNames };
}

const SIGNAL_THROTTLE_MS = 10 * 60 * 1000;

/**
 * A Monitor signal (uptime failure, new or returning error, or an alert rule firing) on an app or environment.
 * It goes on the history of every item mapped to it, at most once per 10 minutes per signal, and items set to
 * open incidents get one open incident: the first signal opens it, later ones add an internal note to it.
 */
export async function attachMonitorSignal(ctx: { orgId: string; appId?: string; environmentId?: string; kind: string; key: string; summary: string }): Promise<number> {
  if (!mongoose.Types.ObjectId.isValid(ctx.orgId)) return 0;
  const orgOid = new mongoose.Types.ObjectId(ctx.orgId);
  const or: Record<string, unknown>[] = [];
  if (ctx.appId && mongoose.Types.ObjectId.isValid(ctx.appId)) or.push({ monitorAppIds: new mongoose.Types.ObjectId(ctx.appId) });
  if (ctx.environmentId && mongoose.Types.ObjectId.isValid(ctx.environmentId)) or.push({ monitorEnvironmentIds: new mongoose.Types.ObjectId(ctx.environmentId) });
  if (!or.length) return 0;
  const cis = await CmdbCi.find({ taskflowOrganizationId: orgOid, lifecycle: { $ne: 'retired' }, $or: or }).select('ciKey name autoIncident customerOrgIds').lean();
  let touched = 0;
  for (const ci of cis) {
    const recent = await CmdbCiEvent.exists({ ciId: ci._id, kind: 'monitor', summary: ctx.summary.slice(0, 500), at: { $gte: new Date(Date.now() - SIGNAL_THROTTLE_MS) } });
    if (recent) continue;
    await recordCiEvent(orgOid, ci._id as mongoose.Types.ObjectId, { kind: 'monitor', summary: ctx.summary });
    touched++;
    if (!ci.autoIncident) continue;
    const key = `monitor:${ci._id}`;
    const incident = await ServiceTicket.findOne({ taskflowOrganizationId: orgOid, isIncident: true, affectedCiIds: ci._id, status: { $in: OPEN } }).sort({ createdAt: -1 });
    if (incident) {
      incident.comments.push({ authorName: 'Monitor', body: ctx.summary.slice(0, 2000), internal: true, createdAt: new Date() });
      await incident.save();
    } else {
      await createIncident(orgOid, ci, `Incident: ${ci.name} · ${ctx.summary}`.slice(0, 300), `Opened by Monitor (${ctx.kind}) for ${ci.ciKey} ${ci.name}.\n\n${ctx.summary}`, null, { incidentKey: key, source: 'monitor' });
    }
  }
  return touched;
}

/** Monitor signals never stop Monitor: failures are logged. */
export function attachMonitorSignalSoon(ctx: Parameters<typeof attachMonitorSignal>[0]): void {
  void attachMonitorSignal(ctx).catch((err) => console.error('[cmdb] monitor signal', err));
}
