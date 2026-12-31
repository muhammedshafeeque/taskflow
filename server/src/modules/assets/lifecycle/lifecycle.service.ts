/**
 * Device lifecycle (AUT-211).
 *
 * - Requests: an employee asks for a device from Me; their manager and then IT approve it through the approval engine
 *   (the workspace's chain for device requests when one is on, else manager then IT); IT fulfils it from stock or raises
 *   a draft purchase order for procurement.
 * - Handovers: every check-out is a handover the employee signs for in Me (condition, optional photos, the
 *   acceptable-use policy); check-in records the condition it came back in. Exit returns close the handover too.
 * - Repairs: vendor, ticket reference, expected return, a loaner, and the cost booked as an expense on close.
 * - Disposal: method, buyer or recycler, value, a data-wipe certificate for devices that hold data, and a second person
 *   who approves it. A disposed asset is kept for audit and can't be edited or deleted.
 * - Stock-takes: scan labels (or type tags); closing lists what is missing.
 */
import { checkPickValue, pickOption } from '../../core/pickLists';
import { ASSET_CATEGORY_LIST, holdsCompanyData } from '../assetPickLists';
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { nextWorkspaceNumber } from '../../billing/workspaceNumber';
import { logAudit } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { usersWithPermission } from '../../auth/usersWithPermission';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { cancelForRecord, isApprovalChainEnabled, submitForApproval } from '../../approvals/approvals.service';
import type { IApprovalPolicyStep } from '../../approvals/approval.models';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { Asset } from '../models/asset.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { DocumentRecord } from '../../documents/models/documentRecord.model';
import { PolicyAcceptance } from '../../documents/policyAcceptance';
import {
  AssetHandover,
  AssetLifecycleSettings,
  AssetRepair,
  AssetStockTake,
  CONDITIONS,
  DEVICE_URGENCIES,
  DeviceRequest,
  type Condition,
} from './lifecycle.models';
import { DISPOSAL_METHODS, OUT_OF_USE, canMove, methodNeedsBuyer, methodSkipsWipe, needsWipeCertificate, stockTakeResult, tagFromScan } from './lifecycleMath';
import { activeMember } from '../assetRefs';

type Ws = string | null | undefined;
type Oid = mongoose.Types.ObjectId;
const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const isId = (v: unknown) => typeof v === 'string' && mongoose.isValidObjectId(v);
const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const date = (v: unknown, label: string): Date | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a date`);
  return d;
};
const condition = (v: unknown, label = 'Condition'): Condition => {
  const c = String(v ?? 'good');
  if (!CONDITIONS.includes(c as Condition)) throw new ApiError(400, `${label} must be one of: ${CONDITIONS.join(', ')}`);
  return c as Condition;
};
const uploads = (v: unknown) =>
  Array.isArray(v) ? v.map(String).filter((u) => u.startsWith('/api/uploads/') || /^https:\/\//.test(u)).slice(0, 10) : [];
const tell = (userId: unknown, title: string, body: string, link: string) =>
  void notifyUser({ userId: String(userId), eventKey: 'asset_lifecycle', title, body, link }).catch(() => undefined);

async function itPeople(orgId: string): Promise<string[]> {
  return usersWithPermission(A.INVENTORY.MANAGE, orgId).catch(() => []);
}

async function loadAsset(orgOid: Oid, id: string) {
  const asset = isId(id) ? await Asset.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!asset) throw new ApiError(404, 'Asset not found');
  return asset;
}

function assertInUse(asset: { status: string; assetTag: string }) {
  if ((OUT_OF_USE as readonly string[]).includes(asset.status)) throw new ApiError(409, `${asset.assetTag} is ${asset.status} and can't be used`);
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function getSettings(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const s = await AssetLifecycleSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  const policy = s?.acceptableUsePolicyId ? await DocumentRecord.findById(s.acceptableUsePolicyId).select('title version status').lean() : null;
  return {
    acceptableUsePolicyId: s?.acceptableUsePolicyId ? String(s.acceptableUsePolicyId) : null,
    acceptableUsePolicy: policy ? { _id: String(policy._id), title: policy.title, version: policy.version, status: policy.status } : null,
    repairExpenseCategory: s?.repairExpenseCategory ?? 'hardware',
  };
}

export async function updateSettings(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  if (input.acceptableUsePolicyId !== undefined) {
    if (!input.acceptableUsePolicyId) $unset.acceptableUsePolicyId = 1;
    else {
      const doc = isId(input.acceptableUsePolicyId)
        ? await DocumentRecord.findOne({ _id: input.acceptableUsePolicyId, taskflowOrganizationId: orgOid, kind: 'policy' }).select('_id').lean()
        : null;
      if (!doc) throw new ApiError(400, 'Choose a policy from Documents');
      $set.acceptableUsePolicyId = doc._id;
    }
  }
  if (input.repairExpenseCategory !== undefined) $set.repairExpenseCategory = text(input.repairExpenseCategory, 100) || 'hardware';
  await AssetLifecycleSettings.updateOne(
    { taskflowOrganizationId: orgOid },
    { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}), $setOnInsert: { taskflowOrganizationId: orgOid } },
    { upsert: true }
  );
  logAudit({ userId, action: 'assets.lifecycle.settings', resourceType: 'asset_settings', resourceId: orgId, meta: { workspaceId: orgId, ...$set, cleared: Object.keys($unset) } });
  return getSettings(ws);
}

// ── Requests ────────────────────────────────────────────────────────────────

/** An employee asks for a device or accessory from Me. */
export async function requestDevice(ws: Ws, userId: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  // One of the workspace's asset categories (AUT-246).
  if (!String(input.category ?? '').trim()) throw new ApiError(400, 'Choose what kind of device you need');
  const category = (await checkPickValue(orgOid, ASSET_CATEGORY_LIST, input.category)) as string;
  const reason = text(input.reason, 2000);
  if (!reason) throw new ApiError(400, 'Say why you need it');
  const urgency = String(input.urgency ?? 'normal');
  if (!DEVICE_URGENCIES.includes(urgency as never)) throw new ApiError(400, `Urgency must be one of: ${DEVICE_URGENCIES.join(', ')}`);
  const employee = await HrmsEmployee.findOne({ taskflowOrganizationId: orgOid, userId: oid(userId), status: { $ne: 'terminated' } }).select('_id').lean();
  const number = await nextWorkspaceNumber(orgOid, { model: DeviceRequest, field: 'number', kind: 'device_request', prefix: 'DR-', padding: 4, label: 'device request number' });
  const req = await DeviceRequest.create({ taskflowOrganizationId: orgOid, number, requesterId: oid(userId), employeeId: employee?._id, category, reason, urgency });
  try {
    // The workspace's chain for device requests when it has one; otherwise the manager, then IT.
    const chain = await isApprovalChainEnabled(orgId, 'device_request');
    await submitForApproval(orgId, 'device_request', String(req._id), userId, { source: chain ? 'chain' : 'built_in' });
  } catch (err) {
    await DeviceRequest.deleteOne({ _id: req._id });
    throw err;
  }
  logAudit({ userId, action: 'assets.request.create', resourceType: 'device_request', resourceId: String(req._id), meta: { workspaceId: orgId, number, category, urgency } });
  return getRequest(ws, String(req._id));
}

/** Who approves a device request when the workspace has set no chain for it: the manager, then IT. */
export async function builtInRequestSteps(): Promise<IApprovalPolicyStep[]> {
  return [
    { name: 'Manager', kind: 'manager', level: 1 },
    { name: 'IT', kind: 'permission', permission: A.INVENTORY.MANAGE },
  ];
}

export async function requestInfo(orgId: string, id: string) {
  const r = isId(id) ? await DeviceRequest.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean() : null;
  if (!r) return null;
  const who = await HrmsEmployee.findOne({ taskflowOrganizationId: r.taskflowOrganizationId, userId: r.requesterId }).select('name').lean();
  return {
    title: `${r.number}: ${r.category} for ${who?.name ?? 'an employee'} (${r.urgency} urgency)`,
    amount: 0,
    requesterUserId: String(r.requesterId),
    link: `/assets/lifecycle?request=${r._id}`,
  };
}

/** The approval chain finished, or a built-in step decided. */
export async function applyRequestDecision(orgId: string, id: string, outcome: 'approved' | 'rejected' | 'cancelled', userId: string, note?: string) {
  const r = await DeviceRequest.findOneAndUpdate(
    { _id: oid(id), taskflowOrganizationId: toOrgOid(orgId), status: 'pending_approval' },
    { $set: { status: outcome, decidedBy: oid(userId), decidedAt: new Date(), ...(note ? { decisionNote: text(note, 1000) } : {}) } },
    { new: true }
  ).lean();
  if (!r) return;
  logAudit({ userId, action: `assets.request.${outcome}`, resourceType: 'device_request', resourceId: id, meta: { workspaceId: orgId, note } });
  if (outcome === 'cancelled') return;
  if (String(r.requesterId) !== userId) tell(r.requesterId, `Device request ${r.number} ${outcome}`, note ?? '', '/me?tab=assets');
  if (outcome === 'approved') {
    for (const u of await itPeople(orgId)) if (u !== userId) tell(u, `Device request ${r.number} approved: ${r.category}`, 'Fulfil it from stock or order one.', `/assets/lifecycle?request=${r._id}`);
  }
}

export async function listRequests(ws: Ws, query: { status?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  return DeviceRequest.find(filter).populate('requesterId', 'name email').populate('assetId', 'name assetTag').populate('purchaseOrderId', 'poNumber status').sort({ createdAt: -1 }).limit(500).lean();
}

export async function myRequests(ws: Ws, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return DeviceRequest.find({ taskflowOrganizationId: orgOid, requesterId: oid(userId) }).populate('assetId', 'name assetTag').sort({ createdAt: -1 }).limit(100).lean();
}

export async function getRequest(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const r = isId(id) ? await DeviceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }).populate('requesterId', 'name email').populate('assetId', 'name assetTag').populate('purchaseOrderId', 'poNumber status').lean() : null;
  if (!r) throw new ApiError(404, 'Device request not found');
  return r;
}

/** The requester withdraws, or IT closes a request that won't be fulfilled. */
export async function cancelRequest(ws: Ws, id: string, userId: string, opts: { ownOnly: boolean }) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const r = isId(id) ? await DeviceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!r || (opts.ownOnly && String(r.requesterId) !== userId)) throw new ApiError(404, 'Device request not found');
  if (!canMove('cancel', r.status)) throw new ApiError(409, `${r.number} is ${r.status.replace('_', ' ')} and can't be cancelled`);
  if (r.status === 'pending_approval') await cancelForRecord(orgId, 'device_request', id, userId, 'Request cancelled');
  r.status = 'cancelled';
  await r.save();
  logAudit({ userId, action: 'assets.request.cancel', resourceType: 'device_request', resourceId: id, meta: { workspaceId: orgId } });
  return getRequest(ws, id);
}

/** IT gives an approved request a device from stock: it is checked out to the requester, who then signs for it. */
export async function fulfilFromStock(ws: Ws, id: string, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const r = isId(id) ? await DeviceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!r) throw new ApiError(404, 'Device request not found');
  if (!canMove('fulfil', r.status)) throw new ApiError(409, `${r.number} is ${r.status.replace('_', ' ')}; only an approved request can be fulfilled`);
  if (!isId(input.assetId)) throw new ApiError(400, 'Choose the device to give');
  await checkOut(ws, String(input.assetId), { userId: String(r.requesterId), condition: input.condition, note: input.note, requestId: String(r._id) }, userId);
  r.status = 'fulfilled';
  r.assetId = oid(input.assetId);
  r.fulfilledBy = oid(userId);
  r.fulfilledAt = new Date();
  await r.save();
  logAudit({ userId, action: 'assets.request.fulfil', resourceType: 'device_request', resourceId: id, meta: { workspaceId: orgId, assetId: String(input.assetId) } });
  return getRequest(ws, id);
}

/** Nothing suitable in stock: IT raises a draft purchase order for procurement to complete and send. */
export async function orderForRequest(ws: Ws, id: string, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const r = isId(id) ? await DeviceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!r) throw new ApiError(404, 'Device request not found');
  if (!canMove('order', r.status)) throw new ApiError(409, `${r.number} is ${r.status.replace('_', ' ')}; only an approved request can be ordered`);
  const { createPurchaseOrder } = await import('../../procurement/procurement.service');
  const quantity = Math.max(1, Math.floor(Number(input.quantity ?? 1)) || 1);
  const unitPrice = Number(input.unitPrice ?? 0);
  if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new ApiError(400, 'Unit price must be a positive number');
  const po = await createPurchaseOrder(
    orgId,
    {
      vendorAccountId: input.vendorAccountId,
      title: `${r.number}: ${r.category}`,
      category: 'hardware',
      status: 'draft',
      currency: input.currency,
      lines: [{ description: text(input.description, 500) || `${r.category} for ${r.number}`, quantity, unitPrice }],
      notes: `Device request ${r.number}: ${r.reason}`.slice(0, 2000),
    },
    userId
  );
  r.status = 'ordering';
  r.purchaseOrderId = (po as { _id: Oid })._id;
  await r.save();
  logAudit({ userId, action: 'assets.request.order', resourceType: 'device_request', resourceId: id, meta: { workspaceId: orgId, purchaseOrderId: String(r.purchaseOrderId) } });
  return getRequest(ws, id);
}

// ── Handovers ───────────────────────────────────────────────────────────────

/** Give a device to someone. It stays waiting for their signature in Me until they acknowledge it. */
/** One entry in the asset's own history (AUT-205), so moves made here show there too. */
function move(action: string, status: string, actorId: string, extra: { from?: unknown; to?: unknown; condition?: unknown; note?: unknown } = {}) {
  const note = text(extra.note, 1000);
  const cond = text(extra.condition, 60);
  return {
    action,
    status,
    at: new Date(),
    ...(isId(actorId) ? { by: oid(actorId) } : {}),
    ...(extra.from ? { fromUserId: extra.from } : {}),
    ...(extra.to ? { toUserId: extra.to } : {}),
    ...(cond ? { condition: cond } : {}),
    ...(note ? { note } : {}),
  };
}

export async function checkOut(
  ws: Ws,
  assetId: string,
  input: { userId?: unknown; condition?: unknown; note?: unknown; requestId?: string; loanerForRepairId?: string },
  actorId: string
) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const asset = await loadAsset(orgOid, assetId);
  assertInUse(asset);
  if (!isId(input.userId)) throw new ApiError(400, 'Choose who gets the device');
  // Only an active member of this workspace (AUT-202).
  await activeMember(orgOid, input.userId, 'Person');
  // The one check-out path (AUT-336): a device with someone goes straight to the next person, closing their handover.
  if (asset.status === 'assigned' && asset.assignedUserId) {
    if (String(asset.assignedUserId) === String(input.userId)) throw new ApiError(400, 'They already have this device');
    const conditionAt = condition(input.condition);
    const from = asset.assignedUserId;
    const moved = await Asset.updateOne(
      { _id: asset._id, status: 'assigned', assignedUserId: from },
      { $set: { assignedUserId: oid(input.userId) }, $push: { history: move('transferred', 'assigned', actorId, { from, to: oid(input.userId), condition: conditionAt, note: input.note }) } }
    );
    if (!moved.modifiedCount) throw new ApiError(409, `${asset.assetTag} has just been moved by someone else`);
    await closeHandovers(orgOid, [asset._id], actorId, { condition: conditionAt, note: 'Transferred to another person' });
    await AssetHandover.create({
      taskflowOrganizationId: orgOid,
      assetId: asset._id,
      userId: oid(input.userId),
      conditionOut: conditionAt,
      noteOut: text(input.note, 1000) || undefined,
      handedOverBy: oid(actorId),
      handedOverAt: new Date(),
    });
    logAudit({ userId: actorId, action: 'assets.handover.transfer', resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, from: String(from), to: String(input.userId), condition: conditionAt } });
    tell(input.userId, `Please confirm you received ${asset.name} (${asset.assetTag})`, 'Check its condition and sign for it in Me.', '/me?tab=assets');
    return assetHistory(ws, assetId);
  }
  if (asset.status !== 'in_stock') throw new ApiError(409, `${asset.assetTag} is ${asset.status.replace('_', ' ')}; only a device in stock can be handed over`);
  const conditionOut = condition(input.condition);
  // Claim it in one step, so two people handing out the same laptop can't both win.
  const claimed = await Asset.updateOne(
    { _id: asset._id, status: 'in_stock' },
    { $set: { status: 'assigned', assignedUserId: oid(input.userId) }, $push: { history: move('checked_out', 'assigned', actorId, { to: oid(input.userId), condition: conditionOut, note: input.note }) } }
  );
  if (!claimed.modifiedCount) throw new ApiError(409, `${asset.assetTag} has just been handed to someone else`);
  try {
    await AssetHandover.create({
      taskflowOrganizationId: orgOid,
      assetId: asset._id,
      userId: oid(input.userId),
      requestId: input.requestId ? oid(input.requestId) : undefined,
      loanerForRepairId: input.loanerForRepairId ? oid(input.loanerForRepairId) : undefined,
      conditionOut,
      noteOut: text(input.note, 1000) || undefined,
      handedOverBy: oid(actorId),
      handedOverAt: new Date(),
    });
  } catch (err) {
    await Asset.updateOne({ _id: asset._id }, { $set: { status: 'in_stock' }, $unset: { assignedUserId: 1 }, $pop: { history: 1 } });
    throw err;
  }
  logAudit({ userId: actorId, action: 'assets.handover.out', resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, to: String(input.userId), condition: conditionOut } });
  tell(input.userId, `Please confirm you received ${asset.name} (${asset.assetTag})`, 'Check its condition and sign for it in Me.', '/me?tab=assets');
  return assetHistory(ws, assetId);
}

/** The device comes back: the handover closes with the condition it came back in, and it goes back to stock. */
export async function checkIn(ws: Ws, assetId: string, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const asset = await loadAsset(orgOid, assetId);
  if (asset.status !== 'assigned' || !asset.assignedUserId) throw new ApiError(409, `${asset.assetTag} is not with anyone`);
  const conditionIn = condition(input.condition);
  // Back to stock, or straight for repair (AUT-336: what Inventory's check-in offered).
  const next = input.status === 'in_repair' ? 'in_repair' : 'in_stock';
  await closeHandovers(orgOid, [asset._id], actorId, { condition: conditionIn, note: text(input.note, 1000) || undefined });
  await Asset.updateOne(
    { _id: asset._id, status: 'assigned' },
    { $set: { status: next }, $unset: { assignedUserId: 1 }, $push: { history: move('checked_in', next, actorId, { from: asset.assignedUserId, condition: conditionIn, note: input.note }) } }
  );
  logAudit({ userId: actorId, action: 'assets.handover.in', resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, from: String(asset.assignedUserId), condition: conditionIn } });
  return assetHistory(ws, assetId);
}

/** Close the open handovers of these devices: checked in, or handed back at exit (AUT-100). */
export async function closeHandovers(orgOid: Oid, assetIds: Oid[], actorId: string, opts: { condition?: Condition; note?: string } = {}) {
  if (!assetIds.length) return 0;
  const res = await AssetHandover.updateMany(
    { taskflowOrganizationId: orgOid, assetId: { $in: assetIds }, returnedAt: null },
    { $set: { returnedAt: new Date(), checkedInBy: oid(actorId), ...(opts.condition ? { conditionIn: opts.condition } : {}), ...(opts.note ? { noteIn: opts.note } : {}) } }
  );
  return res.modifiedCount;
}

/** Devices waiting for this person's signature, and the policy they accept with it. */
export async function myHandovers(ws: Ws, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const rows = await AssetHandover.find({ taskflowOrganizationId: orgOid, userId: oid(userId), returnedAt: null })
    .populate('assetId', 'name assetTag category serialNumber')
    .sort({ handedOverAt: -1 })
    .lean();
  const settings = await getSettings(ws);
  const policy = settings.acceptableUsePolicy && !['draft', 'archived'].includes(settings.acceptableUsePolicy.status) ? settings.acceptableUsePolicy : null;
  return { handovers: rows, policy };
}

/** The employee signs for a device: the condition they found it in, optional photos, and the acceptable-use policy. */
export async function acknowledgeHandover(ws: Ws, id: string, userId: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const h = isId(id) ? await AssetHandover.findOne({ _id: id, taskflowOrganizationId: orgOid, userId: oid(userId) }) : null;
  if (!h) throw new ApiError(404, 'Handover not found');
  if (h.returnedAt) throw new ApiError(409, 'This device has already been handed back');
  if (h.acknowledgedAt) throw new ApiError(409, 'You have already signed for this device');
  const { policy } = await myHandovers(ws, userId);
  if (policy) {
    if (input.acceptPolicy !== true) throw new ApiError(400, `Read and accept ${policy.title} to sign for the device`);
    if (Number(input.policyVersion) !== policy.version) throw new ApiError(409, `${policy.title} has changed to version ${policy.version} since you opened it. Read it again before accepting.`);
    h.policyId = oid(policy._id);
    h.policyVersion = policy.version;
    const employee = await HrmsEmployee.findOne({ taskflowOrganizationId: orgOid, userId: oid(userId) }).select('_id').lean();
    if (employee) {
      await PolicyAcceptance.create({ taskflowOrganizationId: orgOid, documentId: oid(policy._id), version: policy.version, employeeId: employee._id, userId: oid(userId), acceptedAt: new Date() }).catch((err) => {
        if ((err as { code?: number }).code !== 11000) throw err;
      });
    }
  }
  h.conditionAcknowledged = condition(input.condition);
  h.acknowledgeNote = text(input.note, 1000) || undefined;
  const photos = uploads(input.photoUrls);
  if (photos.length) h.photoUrls = photos;
  h.acknowledgedAt = new Date();
  await h.save();
  logAudit({ userId, action: 'assets.handover.acknowledge', resourceType: 'asset', resourceId: String(h.assetId), meta: { workspaceId: orgId, condition: h.conditionAcknowledged, policyVersion: h.policyVersion } });
  if (h.conditionAcknowledged !== h.conditionOut) {
    const asset = await Asset.findById(h.assetId).select('name assetTag').lean();
    tell(h.handedOverBy, `${asset?.assetTag ?? 'A device'} was received as ${h.conditionAcknowledged.replace('_', ' ')}`, `Handed over as ${h.conditionOut.replace('_', ' ')}. ${h.acknowledgeNote ?? ''}`.trim(), `/assets/lifecycle?asset=${h.assetId}`);
  }
  return h.toObject();
}

export async function listHandovers(ws: Ws, query: { open?: string; unacknowledged?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.open === 'true') filter.returnedAt = null;
  if (query.unacknowledged === 'true') {
    filter.returnedAt = null;
    filter.acknowledgedAt = null;
  }
  return AssetHandover.find(filter).populate('assetId', 'name assetTag category').populate('userId', 'name email').sort({ handedOverAt: -1 }).limit(500).lean();
}

// ── Repairs ─────────────────────────────────────────────────────────────────

/** Send a device for repair, with an optional loaner for whoever had it. */
export async function startRepair(ws: Ws, assetId: string, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const asset = await loadAsset(orgOid, assetId);
  assertInUse(asset);
  if (asset.status === 'in_repair') throw new ApiError(409, `${asset.assetTag} is already in repair`);
  let vendorAccountId: Oid | undefined;
  if (input.vendorAccountId) {
    const v = isId(input.vendorAccountId) ? await CrmAccount.findOne({ _id: input.vendorAccountId, taskflowOrganizationId: orgOid }).select('_id').lean() : null;
    if (!v) throw new ApiError(400, 'Vendor not found');
    vendorAccountId = v._id as Oid;
  }
  const vendorName = text(input.vendorName, 200) || undefined;
  if (!vendorAccountId && !vendorName) throw new ApiError(400, 'Name the repair vendor');
  const holder = asset.assignedUserId;
  const repair = await AssetRepair.create({
    taskflowOrganizationId: orgOid,
    assetId: asset._id,
    vendorAccountId,
    vendorName,
    ticketRef: text(input.ticketRef, 200) || undefined,
    problem: text(input.problem, 2000) || undefined,
    sentAt: date(input.sentAt, 'Sent date') ?? new Date(),
    expectedReturn: date(input.expectedReturn, 'Expected return'),
    holderUserId: holder,
    openedBy: oid(actorId),
  });
  // The holder keeps the device on record while it is away; their handover stays open.
  await Asset.updateOne({ _id: asset._id }, { $set: { status: 'in_repair' }, $push: { history: move('repair', 'in_repair', actorId, { note: input.problem }) } });
  if (input.loanerAssetId) {
    if (!holder) {
      await rollbackRepair(repair._id, asset._id, asset.status);
      throw new ApiError(400, 'A loaner is for the person who had the device; this one was in stock');
    }
    try {
      await checkOut(ws, String(input.loanerAssetId), { userId: String(holder), condition: input.loanerCondition, note: `Loaner while ${asset.assetTag} is in repair`, loanerForRepairId: String(repair._id) }, actorId);
    } catch (err) {
      await rollbackRepair(repair._id, asset._id, asset.status);
      throw err;
    }
    await AssetRepair.updateOne({ _id: repair._id }, { $set: { loanerAssetId: oid(input.loanerAssetId) } });
  }
  logAudit({ userId: actorId, action: 'assets.repair.start', resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, repairId: String(repair._id), vendor: vendorName ?? String(vendorAccountId) } });
  return assetHistory(ws, assetId);
}

async function rollbackRepair(repairId: Oid, assetId: Oid, status: string) {
  await AssetRepair.deleteOne({ _id: repairId });
  await Asset.updateOne({ _id: assetId }, { $set: { status } });
}

/**
 * The device is back. The cost, when there is one, is booked as an expense to the vendor; the loaner is checked back
 * in; the device goes back to whoever had it, or to stock.
 */
export async function closeRepair(ws: Ws, repairId: string, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const repair = isId(repairId) ? await AssetRepair.findOne({ _id: repairId, taskflowOrganizationId: orgOid }) : null;
  if (!repair) throw new ApiError(404, 'Repair not found');
  if (repair.status !== 'open') throw new ApiError(409, 'This repair is already closed');
  const cost = input.cost === undefined || input.cost === '' ? 0 : Number(input.cost);
  if (!Number.isFinite(cost) || cost < 0) throw new ApiError(400, 'Cost must be zero or more');
  const asset = await Asset.findById(repair.assetId);
  if (!asset) throw new ApiError(404, 'Asset not found');
  const currency = text(input.currency, 3).toUpperCase() || asset.currency || 'USD';
  const fixed = input.fixed !== false;
  // Claim the close first, so a double click books one expense.
  const won = await AssetRepair.updateOne({ _id: repair._id, status: 'open' }, { $set: { status: 'closed', returnedAt: date(input.returnedAt, 'Return date') ?? new Date(), closedBy: oid(actorId), outcome: text(input.outcome, 2000) || undefined, cost, currency } });
  if (!won.modifiedCount) throw new ApiError(409, 'This repair is already closed');
  if (cost > 0) {
    try {
      const { createExpense } = await import('../../accounts/accounts.service');
      const settings = await getSettings(ws);
      const expense = await createExpense(
        orgId,
        {
          description: `Repair of ${asset.name} (${asset.assetTag})${repair.ticketRef ? `, ticket ${repair.ticketRef}` : ''}`,
          category: settings.repairExpenseCategory,
          amount: cost,
          currency,
          vendorAccountId: repair.vendorAccountId ? String(repair.vendorAccountId) : undefined,
          notes: repair.vendorName ? `Repaired by ${repair.vendorName}` : undefined,
          receiptUrls: uploads(input.receiptUrls),
          status: 'submitted',
        },
        actorId
      );
      await AssetRepair.updateOne({ _id: repair._id }, { $set: { expenseId: (expense as { _id: Oid })._id } });
    } catch (err) {
      // Nothing half done: the repair stays open so it can be closed again.
      await AssetRepair.updateOne({ _id: repair._id }, { $set: { status: 'open' }, $unset: { returnedAt: 1, closedBy: 1, outcome: 1, cost: 1, currency: 1 } });
      throw err;
    }
  }
  if (repair.loanerAssetId) {
    const loaner = await Asset.findById(repair.loanerAssetId).select('status assignedUserId').lean();
    if (loaner?.status === 'assigned') {
      await closeHandovers(orgOid, [repair.loanerAssetId], actorId, { condition: input.loanerCondition ? condition(input.loanerCondition, 'Loaner condition') : undefined, note: 'Loaner returned after repair' });
      await Asset.updateOne({ _id: repair.loanerAssetId, status: 'assigned' }, { $set: { status: 'in_stock' }, $unset: { assignedUserId: 1 } });
    }
  }
  if (fixed) {
    const back = asset.assignedUserId ? 'assigned' : 'in_stock';
    await Asset.updateOne({ _id: asset._id, status: 'in_repair' }, { $set: { status: back }, $push: { history: move('restored', back, actorId, { note: 'Back from repair' }) } });
  } else {
    // Beyond repair: it comes off whoever had it and is retired, ready to be disposed of.
    if (asset.assignedUserId) await closeHandovers(orgOid, [asset._id], actorId, { condition: 'not_working', note: 'Beyond repair' });
    await Asset.updateOne(
      { _id: asset._id, status: 'in_repair' },
      { $set: { status: 'retired', retiredAt: new Date() }, $unset: { assignedUserId: 1 }, $push: { history: move('retired', 'retired', actorId, { from: asset.assignedUserId, note: 'Beyond repair' }) } }
    );
  }
  logAudit({ userId: actorId, action: 'assets.repair.close', resourceType: 'asset', resourceId: String(asset._id), meta: { workspaceId: orgId, repairId, cost, currency, fixed } });
  if (asset.assignedUserId && fixed) tell(asset.assignedUserId, `${asset.name} (${asset.assetTag}) is back from repair`, '', '/me?tab=assets');
  return assetHistory(ws, String(asset._id));
}

export async function listRepairs(ws: Ws, query: { status?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = query.status;
  return AssetRepair.find(filter)
    .populate('assetId', 'name assetTag')
    .populate('loanerAssetId', 'name assetTag')
    .populate('vendorAccountId', 'name')
    .populate('holderUserId', 'name')
    .sort({ sentAt: -1 })
    .limit(500)
    .lean();
}

// ── Disposal ────────────────────────────────────────────────────────────────

/** Ask to dispose of a device. It must be back in stock (or retired); a second person approves it. */
export async function requestDisposal(ws: Ws, assetId: string, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const asset = await loadAsset(orgOid, assetId);
  if (asset.status === 'disposed') throw new ApiError(409, `${asset.assetTag} is already disposed`);
  if (asset.status === 'assigned' || asset.status === 'in_repair') throw new ApiError(409, `${asset.assetTag} is ${asset.status.replace('_', ' ')}; get it back before disposing of it`);
  if (asset.disposal?.status === 'pending') throw new ApiError(409, `${asset.assetTag} is already waiting for disposal approval`);
  const method = String(input.method ?? '');
  if (!DISPOSAL_METHODS.includes(method as never)) throw new ApiError(400, `Method must be one of: ${DISPOSAL_METHODS.join(', ')}`);
  const party = text(input.party, 200);
  if (methodNeedsBuyer(method) && !party) throw new ApiError(400, 'Name the buyer');
  const value = input.value === undefined || input.value === '' ? 0 : Number(input.value);
  if (!Number.isFinite(value) || value < 0) throw new ApiError(400, 'Value received must be zero or more');
  const certificate = uploads(input.wipeCertificateUrl === undefined ? [] : [input.wipeCertificateUrl])[0];
  if (needsWipeCertificate(await holdsCompanyData(orgOid, asset.category), method) && !certificate) {
    const name = (await pickOption(orgOid, ASSET_CATEGORY_LIST, asset.category))?.label ?? asset.category;
    throw new ApiError(400, `A ${name.toLowerCase()} can hold company data: upload the data-wipe certificate before disposing of it`);
  }
  asset.disposal = {
    status: 'pending',
    method,
    party: party || undefined,
    value,
    currency: text(input.currency, 3).toUpperCase() || asset.currency || 'USD',
    disposedOn: date(input.disposedOn, 'Disposal date') ?? new Date(),
    wipeCertificateUrl: certificate,
    wipeNotNeededReason: methodSkipsWipe(method) ? `Device ${method}` : undefined,
    notes: text(input.notes, 2000) || undefined,
    requestedBy: oid(actorId),
    requestedAt: new Date(),
  } as never;
  await asset.save();
  logAudit({ userId: actorId, action: 'assets.disposal.request', resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, method, value } });
  for (const u of await itPeople(orgId)) if (u !== actorId) tell(u, `Approve disposal of ${asset.name} (${asset.assetTag})?`, `${method}${party ? ` to ${party}` : ''}`, `/assets/lifecycle?tab=disposals`);
  return assetHistory(ws, assetId);
}

/** Someone other than who asked approves or rejects the disposal. Approved, the asset ends as disposed. */
export async function decideDisposal(ws: Ws, assetId: string, decisionRaw: unknown, noteRaw: unknown, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const decision = decisionRaw === 'approve' ? 'approve' : decisionRaw === 'reject' ? 'reject' : null;
  if (!decision) throw new ApiError(400, 'Decision must be approve or reject');
  const asset = await loadAsset(orgOid, assetId);
  if (asset.disposal?.status !== 'pending') throw new ApiError(409, `${asset.assetTag} is not waiting for disposal approval`);
  if (String(asset.disposal.requestedBy) === actorId) throw new ApiError(403, 'Someone other than who asked must approve a disposal');
  const note = text(noteRaw, 1000) || undefined;
  if (decision === 'reject' && !note) throw new ApiError(400, 'Give a reason for rejecting the disposal');
  const set =
    decision === 'approve'
      ? { status: 'disposed', 'disposal.status': 'approved', 'disposal.approvedBy': oid(actorId), 'disposal.approvedAt': new Date(), 'disposal.decisionNote': note }
      : { 'disposal.status': 'rejected', 'disposal.approvedBy': oid(actorId), 'disposal.approvedAt': new Date(), 'disposal.decisionNote': note };
  const won = await Asset.updateOne(
    { _id: asset._id, 'disposal.status': 'pending' },
    { $set: set, ...(decision === 'approve' ? { $push: { history: move('disposed', 'disposed', actorId, { note: [asset.disposal.method, note].filter(Boolean).join(': ') }) } } : {}) }
  );
  if (!won.modifiedCount) throw new ApiError(409, 'This disposal has just been decided');
  // Approved: cost and accumulated depreciation come off the books, with the gain or loss (AUT-212).
  if (decision === 'approve') await import('../depreciation/depreciation.service').then((m) => m.postDisposal(orgId, assetId, actorId));
  logAudit({ userId: actorId, action: `assets.disposal.${decision === 'approve' ? 'approved' : 'rejected'}`, resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, note, method: asset.disposal.method } });
  tell(asset.disposal.requestedBy, `Disposal of ${asset.assetTag} ${decision === 'approve' ? 'approved' : 'rejected'}`, note ?? '', `/assets/lifecycle?asset=${asset._id}`);
  return assetHistory(ws, assetId);
}

export async function listDisposals(ws: Ws, query: { status?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, 'disposal.status': query.status ? query.status : { $exists: true } };
  return Asset.find(filter).select('name assetTag category status purchaseCost currency disposal').populate('disposal.requestedBy', 'name').populate('disposal.approvedBy', 'name').sort({ 'disposal.requestedAt': -1 }).limit(500).lean();
}

// ── One device's story ──────────────────────────────────────────────────────

export async function assetHistory(ws: Ws, assetId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const asset = isId(assetId)
    ? await Asset.findOne({ _id: assetId, taskflowOrganizationId: orgOid }).populate('assignedUserId', 'name email').populate('disposal.requestedBy', 'name').populate('disposal.approvedBy', 'name').lean()
    : null;
  if (!asset) throw new ApiError(404, 'Asset not found');
  const [handovers, repairs, requests] = await Promise.all([
    AssetHandover.find({ assetId: asset._id }).populate('userId', 'name email').populate('handedOverBy', 'name').populate('checkedInBy', 'name').sort({ handedOverAt: -1 }).lean(),
    AssetRepair.find({ assetId: asset._id }).populate('vendorAccountId', 'name').populate('loanerAssetId', 'name assetTag').sort({ sentAt: -1 }).lean(),
    DeviceRequest.find({ assetId: asset._id }).select('number category status requesterId').lean(),
  ]);
  return { asset, handovers, repairs, requests };
}

/** A label scan opens the device: by tag, for anyone who may see the inventory. */
export async function findByTag(ws: Ws, raw: unknown) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const tag = tagFromScan(raw);
  if (!tag) throw new ApiError(400, 'Give an asset tag');
  const asset = await Asset.findOne({ taskflowOrganizationId: orgOid, assetTag: tag }).select('_id').lean();
  if (!asset) throw new ApiError(404, `No asset with tag ${tag}`);
  return assetHistory(ws, String(asset._id));
}

// ── Stock-takes ─────────────────────────────────────────────────────────────

export async function startStockTake(ws: Ws, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const name = text(input.name, 200) || `Stock-take ${new Date().toISOString().slice(0, 10)}`;
  const location = text(input.location, 200) || undefined;
  // Expected: every device still in use (here, when a location is given). Devices with people are expected too: the
  // stock-take is the time to see them.
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, status: { $nin: [...OUT_OF_USE] } };
  if (location) filter.location = location;
  const expected = await Asset.find(filter).select('_id').lean();
  const st = await AssetStockTake.create({ taskflowOrganizationId: orgOid, name, location, expectedIds: expected.map((a) => a._id), startedBy: oid(actorId) });
  logAudit({ userId: actorId, action: 'assets.stocktake.start', resourceType: 'asset_stocktake', resourceId: String(st._id), meta: { workspaceId: orgId, expected: expected.length, location } });
  return getStockTake(ws, String(st._id));
}

/** One scan: the label's link or the tag typed in. Scanning the same device twice counts once. */
export async function recordScan(ws: Ws, id: string, raw: unknown, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const st = isId(id) ? await AssetStockTake.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!st) throw new ApiError(404, 'Stock-take not found');
  if (st.status !== 'open') throw new ApiError(409, 'This stock-take is closed');
  const tag = tagFromScan(raw);
  if (!tag) throw new ApiError(400, 'Scan a label or type a tag');
  const asset = await Asset.findOne({ taskflowOrganizationId: orgOid, assetTag: tag }).select('_id name assetTag').lean();
  const already = st.scans.some((s) => (asset ? String(s.assetId) === String(asset._id) : s.tag === tag));
  if (!already) {
    const expected = Boolean(asset && st.expectedIds.some((e) => String(e) === String(asset._id)));
    st.scans.push({ assetId: asset?._id as Oid | undefined, tag, at: new Date(), by: oid(actorId), expected });
    await st.save();
  }
  return { tag, known: Boolean(asset), asset: asset ? { _id: String(asset._id), name: asset.name, assetTag: asset.assetTag } : null, alreadyScanned: already, stockTake: await getStockTake(ws, id) };
}

export async function closeStockTake(ws: Ws, id: string, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const st = isId(id) ? await AssetStockTake.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!st) throw new ApiError(404, 'Stock-take not found');
  if (st.status !== 'open') throw new ApiError(409, 'This stock-take is already closed');
  const result = stockTakeResult(st.expectedIds.map(String), st.scans.filter((s) => s.assetId).map((s) => String(s.assetId)));
  st.status = 'closed';
  st.closedBy = oid(actorId);
  st.closedAt = new Date();
  st.missingIds = result.missing.map(oid);
  await st.save();
  logAudit({ userId: actorId, action: 'assets.stocktake.close', resourceType: 'asset_stocktake', resourceId: id, meta: { workspaceId: orgId, found: result.found.length, missing: result.missing.length, unexpected: result.unexpected.length } });
  return getStockTake(ws, id);
}

export async function listStockTakes(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const rows = await AssetStockTake.find({ taskflowOrganizationId: orgOid }).select('name location status expectedIds scans missingIds createdAt closedAt').sort({ createdAt: -1 }).limit(100).lean();
  return rows.map((s) => ({
    _id: String(s._id),
    name: s.name,
    location: s.location,
    status: s.status,
    expected: s.expectedIds.length,
    scanned: s.scans.length,
    missing: s.missingIds?.length ?? null,
    createdAt: s.createdAt,
    closedAt: s.closedAt,
  }));
}

export async function getStockTake(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const st = isId(id) ? await AssetStockTake.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean() : null;
  if (!st) throw new ApiError(404, 'Stock-take not found');
  const result = stockTakeResult(st.expectedIds.map(String), st.scans.filter((s) => s.assetId).map((s) => String(s.assetId)));
  const ids = [...new Set([...st.expectedIds.map(String), ...result.unexpected])];
  const assets = await Asset.find({ _id: { $in: ids } }).select('name assetTag category status location assignedUserId').populate('assignedUserId', 'name').lean();
  const byId = new Map(assets.map((a) => [String(a._id), a]));
  const pick = (list: string[]) => list.map((i) => byId.get(i)).filter(Boolean);
  return {
    _id: String(st._id),
    name: st.name,
    location: st.location,
    status: st.status,
    createdAt: st.createdAt,
    closedAt: st.closedAt,
    expected: st.expectedIds.length,
    found: pick(result.found),
    missing: pick(result.missing),
    unexpected: pick(result.unexpected),
    unknownTags: st.scans.filter((s) => !s.assetId).map((s) => s.tag),
  };
}
