import { ApiError } from '../../utils/ApiError';
import { checkPickValue, pickListLabels } from '../core/pickLists';
import { ASSET_CATEGORY_LIST } from './assetPickLists';
import { escapeRegex } from '../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import mongoose from 'mongoose';
import { logAudit } from '../auditLogs/logAudit';
import { Asset, ASSET_STATUSES, type AssetMoveAction, type AssetStatus, type IAssetMove } from './models/asset.model';
import { AssetLicense } from './models/assetLicense.model';
import { nextAssetTag } from './assetTag';
import { activeMember, hideOutsideUsers, refId, workspaceAccount, workspacePurchaseOrder } from './assetRefs';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { fxFor } from '../core/fx.service';
import { alreadyExpired, convertTotals, daysUntil, expiringWithin, LICENSE_BILLING_PERIODS, licenseAnnualCost, sumByCurrency } from './assetMath';
import { currencyFor } from '../core/baseCurrency';
import { cleanSoftware, softwareFilter, softwareSoonDays, softwareSummary, supportOf, withSupport, type SoftwareEntry } from './software';

function asDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Fields a plain edit may change. Who has it and its status move only through check-out, check-in, repair and retire (AUT-205). */
const EDIT_FIELDS = [
  'name', 'category', 'serialNumber', 'manufacturer', 'deviceModel', 'location', 'purchaseCost', 'currency',
  'ipAddress', 'hostname', 'environment', 'notes', 'ownerTeamId',
] as const;

type Oid = mongoose.Types.ObjectId;
type Actor = string | undefined;
const oidOf = (id: string | undefined) => (id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined);
const sameId = (a: unknown, b: unknown) => (refId(a) ?? null) === (refId(b) ?? null);
const text = (v: unknown, max: number) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));

function moveEntry(action: AssetMoveAction, status: AssetStatus, input: { from?: Oid | null; to?: Oid | null; by?: Actor; condition?: unknown; note?: unknown; at?: Date }): IAssetMove {
  const condition = text(input.condition, 60);
  const note = text(input.note, 1000);
  return {
    action,
    status,
    at: input.at ?? new Date(),
    ...(input.from ? { fromUserId: input.from } : {}),
    ...(input.to ? { toUserId: input.to } : {}),
    ...(oidOf(input.by) ? { by: oidOf(input.by) } : {}),
    ...(condition ? { condition } : {}),
    ...(note ? { note } : {}),
  };
}

function audit(userId: Actor, action: string, asset: { _id: unknown; assetTag?: string; name?: string }, meta: Record<string, unknown> = {}) {
  logAudit({ userId, action, resourceType: 'asset', resourceId: String(asset._id), meta: { assetTag: asset.assetTag, name: asset.name, ...meta } });
}

/** A move date: today when not given, never in the future. */
function moveDate(value: unknown): Date {
  if (value === undefined || value === null || value === '') return new Date();
  const d = asDate(value);
  if (!d) throw new ApiError(400, 'Invalid date');
  if (d.getTime() > Date.now() + 86_400_000) throw new ApiError(400, 'The date cannot be in the future');
  return d;
}

/** Whether an asset can still be deleted: a fresh mistake, never handed out, not from a PO, not retired (AUT-205). */
export function assetCanBeDeleted(a: { status: string; assignedUserId?: unknown; purchaseOrderId?: unknown; history?: Array<{ action: string }> }): boolean {
  if (a.assignedUserId || a.purchaseOrderId) return false;
  if (a.status === 'retired' || a.status === 'disposed') return false;
  return !(a.history ?? []).some((h) => h.action !== 'created');
}

const ACCOUNT_POPULATE = (orgOid: Oid, path: string) => ({ path, select: 'name', match: { taskflowOrganizationId: orgOid } });

/** An owner team must be one of this workspace's teams (AUT-206). */
async function checkOwnerTeam(orgOid: mongoose.Types.ObjectId, teamId: unknown): Promise<mongoose.Types.ObjectId | undefined> {
  if (teamId === null || teamId === undefined || teamId === '') return undefined;
  if (!mongoose.Types.ObjectId.isValid(String(teamId))) throw new ApiError(400, 'Owner team is not valid');
  const team = await ResourceTeam.findOne({ _id: String(teamId), taskflowOrganizationId: orgOid }).select('_id').lean();
  if (!team) throw new ApiError(400, 'Owner team is not in this workspace');
  return team._id as mongoose.Types.ObjectId;
}

function checkBillingPeriod(value: unknown): 'monthly' | 'yearly' {
  const v = String(value ?? 'yearly');
  if (!LICENSE_BILLING_PERIODS.includes(v as 'monthly')) throw new ApiError(400, 'Billing period must be monthly or yearly');
  return v as 'monthly' | 'yearly';
}

/** Teams that can own assets, for the owner picker on the asset form (AUT-206). */
export async function listOwnerTeams(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  return ResourceTeam.find({ taskflowOrganizationId: toOrgOid(orgId) }).select('name color').sort({ name: 1 }).lean();
}

// ── Assets (inventory / servers / warranty share one collection) ─────────────

/** Installed software (AUT-272) and what the asset keeps for filters and reminders. */
function softwareFields(input: unknown): { installedSoftware?: SoftwareEntry[]; softwareEnded: boolean; softwareEndsOn?: Date } {
  const list = cleanSoftware(input);
  return { installedSoftware: list.length ? list : undefined, ...softwareSummary(list) };
}

export async function listAssets(
  workspaceId: string | null | undefined,
  query: { category?: string; status?: string; warrantyWithinDays?: string; warrantyExpired?: string; amcWithinDays?: string; amcExpired?: string; search?: string; software?: string } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.category) filter.category = String(query.category);
  if (query.status) filter.status = String(query.status);
  if (query.search) filter.name = new RegExp(escapeRegex(String(query.search)), 'i');
  // Expiring and already-expired are separate lists of items still in use; retired items never show (AUT-206).
  const coverage: Record<string, unknown>[] = [];
  const now = new Date();
  if (query.warrantyWithinDays) {
    const days = Number(query.warrantyWithinDays);
    if (!Number.isFinite(days) || days < 0) throw new ApiError(400, 'warrantyWithinDays must be a number of days');
    coverage.push(expiringWithin('warrantyExpiry', days, now));
  }
  if (query.warrantyExpired === 'true') coverage.push(alreadyExpired('warrantyExpiry', now));
  if (query.amcWithinDays) {
    const days = Number(query.amcWithinDays);
    if (!Number.isFinite(days) || days < 0) throw new ApiError(400, 'amcWithinDays must be a number of days');
    coverage.push(expiringWithin('amcExpiry', days, now));
  }
  if (query.amcExpired === 'true') coverage.push(alreadyExpired('amcExpiry', now));
  // AUT-272: software whose support has ended, or ends within the workspace's warning window.
  const soonDays = await softwareSoonDays(orgOid);
  if (query.software === 'ended' || query.software === 'ending') {
    Object.assign(filter, softwareFilter(query.software, soonDays, now));
    if (!query.status) filter.status = { $nin: ['retired', 'disposed'] };
  } else if (query.software) throw new ApiError(400, 'software must be ended or ending');
  if (coverage.length) {
    if (query.status === 'retired' || query.status === 'disposed') return [];
    filter.$or = coverage.map(({ status: _s, ...rest }) => rest);
    if (!query.status) filter.status = { $nin: ['retired', 'disposed'] };
  }
  const rows = await Asset.find(filter)
    .select('-history')
    .populate('ownerTeamId', 'name')
    .populate('assignedUserId', 'name email')
    .populate(ACCOUNT_POPULATE(orgOid, 'vendorAccountId'))
    .populate(ACCOUNT_POPULATE(orgOid, 'accountId'))
    .populate({ path: 'purchaseOrderId', select: 'poNumber', match: { taskflowOrganizationId: orgOid } })
    .sort({ updatedAt: -1 })
    .lean();
  // An id stored before AUT-202 may name someone outside the workspace: never show them.
  const shown = await hideOutsideUsers(orgOid, rows as unknown as Record<string, unknown>[], ['assignedUserId']);
  const full = await Asset.find({ _id: { $in: rows.map((r) => r._id) } }).select('status assignedUserId purchaseOrderId history.action').lean();
  const deletable = new Map(full.map((a) => [String(a._id), assetCanBeDeleted(a as never)]));
  return shown.map((r) => withSupport({ ...r, canDelete: deletable.get(String(r._id)) ?? false } as Record<string, unknown> & { installedSoftware?: SoftwareEntry[] }, soonDays, now));
}

/** One asset with its assignment history, people named (AUT-205). */
export async function getAsset(id: string, workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Asset not found');
  const a = await Asset.findOne({ _id: id, taskflowOrganizationId: orgOid })
    .populate('assignedUserId', 'name email')
    .populate('history.fromUserId', 'name email')
    .populate('history.toUserId', 'name email')
    .populate('history.by', 'name')
    .populate(ACCOUNT_POPULATE(orgOid, 'vendorAccountId'))
    .populate(ACCOUNT_POPULATE(orgOid, 'accountId'))
    .populate({ path: 'purchaseOrderId', select: 'poNumber', match: { taskflowOrganizationId: orgOid } })
    .lean();
  if (!a) throw new ApiError(404, 'Asset not found');
  const [shown] = await hideOutsideUsers(orgOid, [a as unknown as Record<string, unknown>], ['assignedUserId']);
  const history = await hideOutsideUsers(orgOid, ((a.history ?? []) as unknown as Record<string, unknown>[]), ['fromUserId', 'toUserId', 'by']);
  return withSupport({ ...shown, history: history.slice().reverse(), canDelete: assetCanBeDeleted(a as never) } as Record<string, unknown> & { installedSoftware?: SoftwareEntry[] }, await softwareSoonDays(orgOid));
}

/** Who had which assets over time, newest first: for lost devices, incidents and exits (AUT-205). */
export async function assetHistoryForUser(workspaceId: string | null | undefined, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(userId)) throw new ApiError(400, 'Invalid person');
  const uid = new mongoose.Types.ObjectId(userId);
  const assets = await Asset.find({ taskflowOrganizationId: orgOid, $or: [{ 'history.toUserId': uid }, { 'history.fromUserId': uid }, { assignedUserId: uid }] })
    .select('assetTag name category status assignedUserId history')
    .lean();
  return assets.map((a) => {
    const spells: Array<{ from: Date; to: Date | null }> = [];
    for (const h of a.history ?? []) {
      if (h.toUserId && uid.equals(h.toUserId)) spells.push({ from: h.at, to: null });
      if (h.fromUserId && uid.equals(h.fromUserId) && spells.length && !spells[spells.length - 1].to) spells[spells.length - 1].to = h.at;
    }
    return { _id: a._id, assetTag: a.assetTag, name: a.name, category: a.category, status: a.status, holdsNow: Boolean(a.assignedUserId && uid.equals(a.assignedUserId)), held: spells };
  });
}

export async function createAsset(workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!input.name || !String(input.name).trim()) throw new ApiError(400, 'Name is required');
  if (input.status === 'disposed') throw new ApiError(400, 'A new asset can not start as disposed');
  const status = (input.status ?? 'in_stock') as AssetStatus;
  if (!ASSET_STATUSES.includes(status)) throw new ApiError(400, `Status must be one of ${ASSET_STATUSES.join(', ')}`);
  const assignee = refId(input.assignedUserId) ? await activeMember(orgOid, input.assignedUserId, 'Assigned person') : undefined;
  if (assignee && status !== 'assigned' && status !== 'in_repair') throw new ApiError(400, 'An asset given to someone is assigned or in repair');
  if (!assignee && status === 'assigned') throw new ApiError(400, 'Choose who the asset is assigned to');
  const [accountId, vendorAccountId, purchaseOrderId] = await Promise.all([
    workspaceAccount(orgOid, input.accountId, 'Account'),
    workspaceAccount(orgOid, input.vendorAccountId, 'Vendor'),
    workspacePurchaseOrder(orgOid, input.purchaseOrderId),
  ]);
  const tag = input.assetTag && String(input.assetTag).trim() ? String(input.assetTag).trim() : await nextAssetTag(orgOid);
  const history: IAssetMove[] = [moveEntry('created', assignee ? 'in_stock' : status, { by: userId })];
  if (assignee) history.push(moveEntry('checked_out', status, { to: assignee, by: userId }));
  try {
    const doc = await Asset.create({
      taskflowOrganizationId: orgOid,
      assetTag: tag,
      name: String(input.name).trim(),
      category: (await checkPickValue(orgOid, ASSET_CATEGORY_LIST, input.category ?? 'laptop')) ?? 'laptop',
      status,
      serialNumber: input.serialNumber,
      manufacturer: input.manufacturer,
      deviceModel: input.deviceModel,
      assignedUserId: assignee,
      accountId,
      vendorAccountId,
      purchaseOrderId,
      location: input.location,
      purchaseDate: asDate(input.purchaseDate),
      purchaseCost: Number(input.purchaseCost ?? 0),
      currency: await currencyFor(orgOid, input.currency),
      warrantyExpiry: asDate(input.warrantyExpiry),
      amcExpiry: asDate(input.amcExpiry),
      ipAddress: input.ipAddress,
      hostname: input.hostname,
      environment: input.environment,
      ...softwareFields(input.installedSoftware),
      notes: input.notes,
      history,
      ...(status === 'retired' ? { retiredAt: new Date() } : {}),
      ownerTeamId: await checkOwnerTeam(orgOid, input.ownerTeamId),
    });
    audit(userId, 'assets.asset.created', doc, { status, assignedUserId: assignee ? String(assignee) : undefined });
    return doc.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'Asset tag already exists');
    throw err;
  }
}

export async function updateAsset(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Asset not found');
  const asset = await Asset.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!asset) throw new ApiError(404, 'Asset not found');
  // A disposed device is kept as it was for audit; disposal itself goes through approval (AUT-211).
  if (asset.status === 'disposed') throw new ApiError(409, `${asset.assetTag} is disposed and kept for audit; it can't be changed`);
  if (input.status === 'disposed') throw new ApiError(400, 'Dispose of a device from Lifecycle, with its method and approval');
  if (asset.disposal?.status === 'pending' && 'status' in input && input.status !== asset.status) throw new ApiError(409, `${asset.assetTag} is waiting for disposal approval`);
  // The form may send back who has it and the status unchanged; only a change goes through the move rules.
  if ('assignedUserId' in input && !sameId(input.assignedUserId, asset.assignedUserId)) {
    throw new ApiError(400, 'Use Check out or Check in to change who has the asset');
  }
  // The workspace's asset categories (AUT-246); an asset keeps one that was switched off since.
  if ('category' in input) input = { ...input, category: (await checkPickValue(orgOid, ASSET_CATEGORY_LIST, input.category, asset.category)) ?? asset.category };
  const changed: Record<string, unknown> = {};
  for (const key of EDIT_FIELDS) {
    if (!(key in input)) continue;
    const val = input[key];
    if (key === 'ownerTeamId') {
      if (!sameId(val, asset.ownerTeamId)) {
        asset.ownerTeamId = await checkOwnerTeam(orgOid, val);
        changed.ownerTeamId = asset.ownerTeamId ? String(asset.ownerTeamId) : null;
      }
      continue;
    }
    const next = key === 'purchaseCost' ? Number(val) : val === '' ? undefined : val;
    if (key === 'purchaseCost' && !Number.isFinite(next as number)) throw new ApiError(400, 'Purchase cost must be a number');
    if ((asset as unknown as Record<string, unknown>)[key] !== next) changed[key] = next;
    (asset as unknown as Record<string, unknown>)[key] = next;
  }
  if ('accountId' in input && !sameId(input.accountId, asset.accountId)) {
    asset.accountId = await workspaceAccount(orgOid, input.accountId, 'Account');
    changed.accountId = asset.accountId ? String(asset.accountId) : null;
  }
  if ('vendorAccountId' in input && !sameId(input.vendorAccountId, asset.vendorAccountId)) {
    asset.vendorAccountId = await workspaceAccount(orgOid, input.vendorAccountId, 'Vendor');
    changed.vendorAccountId = asset.vendorAccountId ? String(asset.vendorAccountId) : null;
  }
  if ('purchaseOrderId' in input && !sameId(input.purchaseOrderId, asset.purchaseOrderId)) {
    asset.purchaseOrderId = await workspacePurchaseOrder(orgOid, input.purchaseOrderId);
    changed.purchaseOrderId = asset.purchaseOrderId ? String(asset.purchaseOrderId) : null;
  }
  if ('purchaseDate' in input) asset.purchaseDate = asDate(input.purchaseDate);
  if ('warrantyExpiry' in input) asset.warrantyExpiry = asDate(input.warrantyExpiry);
  if ('amcExpiry' in input) asset.amcExpiry = asDate(input.amcExpiry);
  if ('installedSoftware' in input) {
    const sw = softwareFields(input.installedSoftware);
    asset.installedSoftware = sw.installedSoftware;
    asset.softwareEnded = sw.softwareEnded;
    asset.softwareEndsOn = sw.softwareEndsOn;
    changed.installedSoftware = (sw.installedSoftware ?? []).map((e) => [e.name, e.version].filter(Boolean).join(' '));
  }

  if ('status' in input && input.status !== asset.status) {
    const next = String(input.status) as AssetStatus;
    if (next === 'in_repair') {
      if (asset.status !== 'in_stock' && asset.status !== 'assigned') throw new ApiError(400, 'Only an asset in stock or assigned can go for repair');
    } else if (asset.status === 'in_repair' && (next === 'in_stock' || next === 'assigned')) {
      if (next === 'in_stock' && asset.assignedUserId) throw new ApiError(400, 'It is still assigned: use Check in to bring it back to stock');
      if (next === 'assigned' && !asset.assignedUserId) throw new ApiError(400, 'Use Check out to give it to someone');
    } else if (next === 'assigned') {
      throw new ApiError(400, 'Use Check out to give the asset to someone');
    } else if (next === 'in_stock') {
      throw new ApiError(400, 'Use Check in to bring the asset back to stock');
    } else if (next === 'retired' || next === 'disposed') {
      throw new ApiError(400, 'Use Retire or Dispose for this');
    } else {
      throw new ApiError(400, `Status must be one of ${ASSET_STATUSES.join(', ')}`);
    }
    asset.history.push(moveEntry(next === 'in_repair' ? 'repair' : 'restored', next, { by: userId, note: input.statusNote }));
    changed.status = { from: asset.status, to: next };
    asset.status = next;
  }
  await asset.save();
  if (Object.keys(changed).length) audit(userId, 'assets.asset.updated', asset, { changed });
  return asset.toObject();
}

async function loadAsset(id: string, orgOid: Oid) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Asset not found');
  const asset = await Asset.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!asset) throw new ApiError(404, 'Asset not found');
  return asset;
}

/** Give an asset to someone (AUT-205). From stock it is a check-out; from another person it is a transfer. */
export async function checkOutAsset(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const asset = await loadAsset(id, orgOid);
  if (asset.status === 'retired' || asset.status === 'disposed') throw new ApiError(400, `${asset.assetTag} is ${asset.status} and can't be handed out`);
  if (asset.status === 'in_repair') throw new ApiError(400, `${asset.assetTag} is in repair: mark it back before handing it out`);
  const to = await activeMember(orgOid, input.userId, 'Person');
  const from = asset.assignedUserId ?? null;
  if (from && to.equals(from)) throw new ApiError(400, 'They already have this asset');
  const at = moveDate(input.date);
  asset.history.push(moveEntry(from ? 'transferred' : 'checked_out', 'assigned', { from, to, by: userId, condition: input.condition, note: input.note, at }));
  asset.assignedUserId = to;
  asset.status = 'assigned';
  await asset.save();
  audit(userId, from ? 'assets.asset.transferred' : 'assets.asset.checked_out', asset, { from: from ? String(from) : undefined, to: String(to), condition: text(input.condition, 60) || undefined });
  return asset.toObject();
}

/** Take an asset back from the person who has it, to stock or for repair (AUT-205). */
export async function checkInAsset(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const asset = await loadAsset(id, orgOid);
  if (!asset.assignedUserId) throw new ApiError(400, `${asset.assetTag} isn't checked out to anyone`);
  const next: AssetStatus = input.status === 'in_repair' ? 'in_repair' : 'in_stock';
  const from = asset.assignedUserId;
  asset.history.push(moveEntry('checked_in', next, { from, by: userId, condition: input.condition, note: input.note, at: moveDate(input.date) }));
  asset.assignedUserId = undefined;
  asset.status = next;
  await asset.save();
  audit(userId, 'assets.asset.checked_in', asset, { from: String(from), status: next, condition: text(input.condition, 60) || undefined });
  return asset.toObject();
}

/**
 * Retire an asset, keeping its record and cost (AUT-205). Disposing of it goes through Lifecycle, with the method,
 * a wipe record and a second person's approval (AUT-211), and is recorded in the history when approved.
 */
export async function retireAsset(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const asset = await loadAsset(id, orgOid);
  if (input.dispose === true || input.status === 'disposed') throw new ApiError(400, 'Dispose of a device from Lifecycle, with its method and approval');
  if (asset.assignedUserId) throw new ApiError(400, `${asset.assetTag} is still with someone: check it in first`);
  if (asset.status === 'disposed') throw new ApiError(400, `${asset.assetTag} is already disposed`);
  if (asset.status === 'retired') throw new ApiError(400, `${asset.assetTag} is already retired`);
  if (asset.disposal?.status === 'pending') throw new ApiError(409, `${asset.assetTag} is waiting for disposal approval`);
  const at = moveDate(input.date);
  asset.history.push(moveEntry('retired', 'retired', { by: userId, note: input.note, condition: input.condition, at }));
  asset.status = 'retired';
  asset.retiredAt = at;
  await asset.save();
  audit(userId, 'assets.asset.retired', asset, { note: text(input.note, 300) || undefined });
  return asset.toObject();
}

/** Bring a retired asset back to stock (a disposed one has left the company and can't come back). */
export async function restoreAsset(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const asset = await loadAsset(id, orgOid);
  if (asset.status !== 'retired') throw new ApiError(400, asset.status === 'disposed' ? `${asset.assetTag} was disposed of and can't be brought back` : `${asset.assetTag} isn't retired`);
  asset.history.push(moveEntry('restored', 'in_stock', { by: userId, note: input.note }));
  asset.status = 'in_stock';
  asset.retiredAt = undefined;
  await asset.save();
  audit(userId, 'assets.asset.restored', asset);
  return asset.toObject();
}

export async function deleteAsset(id: string, workspaceId: string | null | undefined, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const asset = await loadAsset(id, orgOid);
  if (asset.status === 'disposed') throw new ApiError(409, `${asset.assetTag} is disposed and kept for audit; it can't be deleted`);
  if (!assetCanBeDeleted(asset)) {
    throw new ApiError(400, `${asset.assetTag} has a history${asset.purchaseOrderId ? ' and came from a purchase order' : ''}: retire or dispose of it instead, so its record stays`);
  }
  const deleted = await Asset.findOneAndDelete({ _id: asset._id, taskflowOrganizationId: orgOid, 'history.1': { $exists: false }, assignedUserId: { $exists: false } });
  if (!deleted) throw new ApiError(409, `${asset.assetTag} was changed at the same moment. Reload it`);
  audit(userId, 'assets.asset.deleted', deleted, { status: deleted.status, purchaseCost: deleted.purchaseCost });
  return { deleted: true };
}

// ── Licenses ─────────────────────────────────────────────────────────────────

type LicenseRow = { assignedUserIds?: unknown[]; seatsTotal?: number } & Record<string, unknown>;
/** Used seats are the people holding one (AUT-204); more of them than seats is flagged. */
function seatFigures<T extends LicenseRow>(l: T) {
  const used = (l.assignedUserIds ?? []).length;
  const total = Number(l.seatsTotal ?? 0);
  return { ...l, seatsUsed: used, seatsFree: Math.max(0, total - used), overAllocated: used > total };
}

export async function listLicenses(workspaceId: string | null | undefined, query: { status?: string } = {}) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = String(query.status);
  const rows = await AssetLicense.find(filter)
    .select('-seatHistory')
    .populate(ACCOUNT_POPULATE(orgOid, 'vendorAccountId'))
    .populate('assignedUserIds', 'name email')
    .sort({ renewalDate: 1 })
    .lean();
  const shown = await hideOutsideUsers(orgOid, rows as unknown as LicenseRow[], ['assignedUserIds']);
  return shown.map(seatFigures);
}

async function licenseSeatsInput(orgOid: Oid, raw: unknown): Promise<Oid[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, 'assignedUserIds must be a list');
  const ids: Oid[] = [];
  for (const v of raw) {
    const id = await activeMember(orgOid, v, 'Seat holder');
    if (!ids.some((x) => x.equals(id))) ids.push(id);
  }
  return ids;
}

function seatsTotalOf(raw: unknown): number {
  const n = Number(raw ?? 1);
  if (!Number.isInteger(n) || n < 0) throw new ApiError(400, 'Total seats must be a whole number of 0 or more');
  return n;
}

export async function createLicense(workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!input.name || !String(input.name).trim()) throw new ApiError(400, 'Name is required');
  const seatsTotal = seatsTotalOf(input.seatsTotal);
  const holders = await licenseSeatsInput(orgOid, input.assignedUserIds);
  if (holders.length > seatsTotal) throw new ApiError(400, `Only ${seatsTotal} seats: ${holders.length} people can't all have one`);
  const [vendorAccountId, purchaseOrderId] = await Promise.all([
    workspaceAccount(orgOid, input.vendorAccountId, 'Vendor'),
    workspacePurchaseOrder(orgOid, input.purchaseOrderId),
  ]);
  const now = new Date();
  const doc = await AssetLicense.create({
    taskflowOrganizationId: orgOid,
    name: String(input.name).trim(),
    vendor: input.vendor,
    vendorAccountId,
    status: input.status ?? 'active',
    seatsTotal,
    seatCost: Number(input.seatCost ?? 0),
    billingPeriod: checkBillingPeriod(input.billingPeriod),
    currency: await currencyFor(orgOid, input.currency),
    renewalDate: asDate(input.renewalDate),
    purchaseOrderId,
    assignedUserIds: holders,
    seatHistory: holders.map((u) => ({ action: 'assigned', userId: u, at: now, ...(oidOf(userId) ? { by: oidOf(userId) } : {}) })),
    notes: input.notes,
    softwareMatch: input.softwareMatch ? String(input.softwareMatch).trim().slice(0, 100) : undefined,
  });
  logAudit({ userId, action: 'assets.license.created', resourceType: 'asset_license', resourceId: String(doc._id), meta: { name: doc.name, seatsTotal, holders: holders.map(String) } });
  return seatFigures(doc.toObject() as unknown as LicenseRow);
}

export async function updateLicense(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'License not found');
  const lic = await AssetLicense.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!lic) throw new ApiError(404, 'License not found');
  if ('seatsUsed' in input && Number(input.seatsUsed) !== lic.assignedUserIds.length) {
    throw new ApiError(400, 'Used seats are counted from the people who have one: assign or release seats instead');
  }
  if ('assignedUserIds' in input) throw new ApiError(400, 'Assign or release seats one person at a time');
  const fields = ['name', 'vendor', 'status', 'currency', 'notes', 'softwareMatch'] as const;
  for (const key of fields) if (key in input) (lic as unknown as Record<string, unknown>)[key] = input[key] === '' ? undefined : input[key];
  if ('vendorAccountId' in input && !sameId(input.vendorAccountId, lic.vendorAccountId)) lic.vendorAccountId = await workspaceAccount(orgOid, input.vendorAccountId, 'Vendor');
  if ('seatsTotal' in input) {
    const total = seatsTotalOf(input.seatsTotal);
    if (total < lic.assignedUserIds.length) throw new ApiError(400, `${lic.assignedUserIds.length} people have a seat: release seats before going down to ${total}`);
    lic.seatsTotal = total;
  }
  if ('seatCost' in input) lic.seatCost = Number(input.seatCost);
  if ('billingPeriod' in input) lic.billingPeriod = checkBillingPeriod(input.billingPeriod);
  if ('renewalDate' in input) lic.renewalDate = asDate(input.renewalDate);
  await lic.save();
  logAudit({ userId, action: 'assets.license.updated', resourceType: 'asset_license', resourceId: String(lic._id), meta: { name: lic.name, fields: Object.keys(input) } });
  return seatFigures(lic.toObject() as unknown as LicenseRow);
}

/** Give someone a seat (AUT-204). Only active members, and never more people than seats. */
export async function assignSeat(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actorId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'License not found');
  const userOid = await activeMember(orgOid, input.userId, 'Seat holder');
  const entry = { action: 'assigned', userId: userOid, at: new Date(), ...(oidOf(actorId) ? { by: oidOf(actorId) } : {}), ...(text(input.note, 500) ? { note: text(input.note, 500) } : {}) };
  // One atomic step, so two people can't both take the last seat.
  const lic = await AssetLicense.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: orgOid, status: 'active', assignedUserIds: { $ne: userOid }, $expr: { $lt: [{ $size: '$assignedUserIds' }, '$seatsTotal'] } },
    [
      { $set: { assignedUserIds: { $concatArrays: ['$assignedUserIds', [userOid]] }, seatHistory: { $concatArrays: [{ $ifNull: ['$seatHistory', []] }, [entry]] } } },
      { $set: { seatsUsed: { $size: '$assignedUserIds' } } },
    ],
    { new: true }
  );
  if (!lic) {
    const now = await AssetLicense.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
    if (!now) throw new ApiError(404, 'License not found');
    if (now.status !== 'active') throw new ApiError(400, `${now.name} is ${now.status}: seats can't be given`);
    if ((now.assignedUserIds ?? []).some((u) => userOid.equals(u))) throw new ApiError(400, 'They already have a seat');
    throw new ApiError(409, `All ${now.seatsTotal} seats of ${now.name} are taken: release one or add seats first`);
  }
  logAudit({ userId: actorId, action: 'assets.license.seat_assigned', resourceType: 'asset_license', resourceId: String(lic._id), meta: { name: lic.name, userId: String(userOid) } });
  return seatFigures(lic.toObject() as unknown as LicenseRow);
}

/** Take a seat back (AUT-204). */
export async function releaseSeat(id: string, workspaceId: string | null | undefined, seatUserId: string, input: Record<string, unknown>, actorId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'License not found');
  if (!mongoose.isValidObjectId(seatUserId)) throw new ApiError(400, 'Invalid person');
  const userOid = new mongoose.Types.ObjectId(seatUserId);
  const entry = { action: 'released', userId: userOid, at: new Date(), ...(oidOf(actorId) ? { by: oidOf(actorId) } : {}), ...(text(input.note, 500) ? { note: text(input.note, 500) } : {}) };
  const lic = await AssetLicense.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: orgOid, assignedUserIds: userOid },
    [
      { $set: { assignedUserIds: { $setDifference: ['$assignedUserIds', [userOid]] }, seatHistory: { $concatArrays: [{ $ifNull: ['$seatHistory', []] }, [entry]] } } },
      { $set: { seatsUsed: { $size: '$assignedUserIds' } } },
    ],
    { new: true }
  );
  if (!lic) {
    if (!(await AssetLicense.exists({ _id: id, taskflowOrganizationId: orgOid }))) throw new ApiError(404, 'License not found');
    throw new ApiError(400, "They don't have a seat on this licence");
  }
  logAudit({ userId: actorId, action: 'assets.license.seat_released', resourceType: 'asset_license', resourceId: String(lic._id), meta: { name: lic.name, userId: seatUserId } });
  return seatFigures(lic.toObject() as unknown as LicenseRow);
}

export async function deleteLicense(id: string, workspaceId: string | null | undefined, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'License not found');
  const lic = await AssetLicense.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
  if (!lic) throw new ApiError(404, 'License not found');
  if ((lic.assignedUserIds ?? []).length) throw new ApiError(400, `${lic.assignedUserIds.length} people still have a seat: release them first, or cancel the licence`);
  await AssetLicense.deleteOne({ _id: lic._id });
  logAudit({ userId, action: 'assets.license.deleted', resourceType: 'asset_license', resourceId: String(lic._id), meta: { name: lic.name } });
  return { deleted: true };
}

// ── Dashboard ────────────────────────────────────────────────────────────────

export async function getAssetsDashboard(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const now = new Date();
  const in60 = new Date();
  in60.setDate(in60.getDate() + 60);

  const [assets, licenses] = await Promise.all([
    Asset.find({ taskflowOrganizationId: orgOid, status: { $ne: 'disposed' } }).select('-history').lean(),
    AssetLicense.find({ taskflowOrganizationId: orgOid }).lean(),
  ]);

  const soonDays = await softwareSoonDays(orgOid);
  const softwareInUse = assets
    .filter((a) => a.status !== 'retired' && (a.installedSoftware ?? []).length)
    .map((a) => {
      const states = (a.installedSoftware ?? []).map((e) => supportOf(e as SoftwareEntry, soonDays).state);
      return { worst: states.includes('ended') ? 'ended' : states.includes('ending') ? 'ending' : 'other' };
    });
  const categoryNames = await pickListLabels(orgOid, ASSET_CATEGORY_LIST);
  const byCategory = [...new Set([...Object.keys(categoryNames), ...assets.map((a) => a.category)])].map((c) => ({
    name: categoryNames[c] ?? c,
    value: assets.filter((a) => a.category === c).length,
  })).filter((r) => r.value > 0);

  const byStatus = ['in_stock', 'assigned', 'in_repair', 'retired', 'disposed'].map((s) => ({
    name: s.replace('_', ' '),
    value: assets.filter((a) => a.status === s).length,
  }));

  const coverageRow = (a: (typeof assets)[number], field: 'warrantyExpiry' | 'amcExpiry') => ({
    _id: String(a._id),
    name: a.name,
    assetTag: a.assetTag,
    category: a.category,
    kind: field === 'warrantyExpiry' ? 'warranty' : 'amc',
    expiresOn: a[field],
    warrantyExpiry: a.warrantyExpiry,
    daysLeft: daysUntil(a[field] as Date, now),
  });
  const inUse = assets.filter((a) => a.status !== 'retired' && a.status !== 'disposed');
  const ends = (a: (typeof assets)[number], field: 'warrantyExpiry' | 'amcExpiry') => (a[field] ? new Date(a[field] as Date).getTime() : NaN);
  // Coverage ending in the next 60 days, and coverage that has already ended, kept apart (AUT-206).
  const expiringAll = (['warrantyExpiry', 'amcExpiry'] as const)
    .flatMap((f) => inUse.filter((a) => ends(a, f) >= now.getTime() && ends(a, f) <= in60.getTime()).map((a) => coverageRow(a, f)))
    .sort((a, b) => a.daysLeft - b.daysLeft);
  const expiredAll = (['warrantyExpiry', 'amcExpiry'] as const)
    .flatMap((f) => inUse.filter((a) => ends(a, f) < now.getTime()).map((a) => coverageRow(a, f)))
    .sort((a, b) => b.daysLeft - a.daysLeft);
  const expiringWarranty = expiringAll.slice(0, 12);
  const expiredWarranty = expiredAll.slice(0, 12);

  // Money is added per currency, then converted to the base currency with Core exchange rates (AUT-206).
  const fx = await fxFor(orgOid);
  const assetValueByCurrency = sumByCurrency(inUse, (a) => a.purchaseCost ?? 0, (a) => a.currency, fx.base);
  const activeLicenses = licenses.filter((l) => l.status === 'active');
  const licenseSpendByCurrency = sumByCurrency(activeLicenses, (l) => licenseAnnualCost(l), (l) => l.currency, fx.base);
  const assetValue = convertTotals(assetValueByCurrency, fx.base, (n, from, to) => fx.convert(n, from, to, now));
  const licenseSpend = convertTotals(licenseSpendByCurrency, fx.base, (n, from, to) => fx.convert(n, from, to, now));
  const totalAssetValue = assetValue.amount;
  const seatsTotal = licenses.reduce((s, l) => s + (l.seatsTotal ?? 0), 0);
  // Used seats are the people holding one (AUT-204), not a typed number.
  const seatsUsed = licenses.reduce((s, l) => s + (l.assignedUserIds ?? []).length, 0);
  const annualLicenseSpend = licenseSpend.amount;

  // Items with the most tickets in the last 90 days (AUT-208).
  const frequentFlyers = await import('./cmdb/cmdbTickets').then((m) => m.frequentFlyers(orgOid, 90, 8));

  const licenseUtilization = licenses
    .map((l) => ({
      name: l.name,
      used: (l.assignedUserIds ?? []).length,
      free: Math.max(0, (l.seatsTotal ?? 0) - (l.assignedUserIds ?? []).length),
    }))
    .sort((a, b) => b.used + b.free - (a.used + a.free))
    .slice(0, 8);

  return {
    counts: {
      totalAssets: assets.length,
      assigned: assets.filter((a) => a.status === 'assigned').length,
      inStock: assets.filter((a) => a.status === 'in_stock').length,
      inRepair: assets.filter((a) => a.status === 'in_repair').length,
      servers: assets.filter((a) => a.category === 'server').length,
      licenses: licenses.length,
      overAllocatedLicenses: licenses.filter((l) => (l.assignedUserIds ?? []).length > (l.seatsTotal ?? 0)).length,
      warrantyExpiring: expiringAll.length,
      warrantyExpired: expiredAll.length,
      // AUT-272: assets in use running software whose support has ended or ends soon.
      softwareEnded: softwareInUse.filter((a) => a.worst === 'ended').length,
      softwareEnding: softwareInUse.filter((a) => a.worst === 'ending').length,
    },
    // Converted to the base currency with the rates on `ratesAsOf`; null when a currency has no rate (see missingRates).
    baseCurrency: fx.base,
    ratesAsOf: now.toISOString().slice(0, 10),
    totalAssetValue,
    assetValueByCurrency,
    seatsTotal,
    seatsUsed,
    annualLicenseSpend,
    licenseSpendByCurrency,
    missingRates: [...new Set([...assetValue.missingRates, ...licenseSpend.missingRates])],
    byCategory,
    byStatus,
    licenseUtilization,
    expiringWarranty,
    expiredWarranty,
    frequentFlyers,
  };
}
