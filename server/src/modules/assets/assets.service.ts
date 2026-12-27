import { ApiError } from '../../utils/ApiError';
import { escapeRegex } from '../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { Asset } from './models/asset.model';
import { AssetLicense } from './models/assetLicense.model';
import { nextAssetTag } from './assetTag';
import mongoose from 'mongoose';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { fxFor } from '../core/fx.service';
import { alreadyExpired, convertTotals, daysUntil, expiringWithin, LICENSE_BILLING_PERIODS, licenseAnnualCost, sumByCurrency } from './assetMath';

function asDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

const ASSET_FIELDS = [
  'name', 'category', 'status', 'serialNumber', 'manufacturer', 'deviceModel', 'assignedUserId',
  'accountId', 'vendorAccountId', 'purchaseOrderId', 'location', 'purchaseCost', 'currency',
  'ipAddress', 'hostname', 'environment', 'notes', 'ownerTeamId',
] as const;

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

export async function listAssets(
  workspaceId: string | null | undefined,
  query: { category?: string; status?: string; warrantyWithinDays?: string; warrantyExpired?: string; amcWithinDays?: string; amcExpired?: string; search?: string } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (query.category) filter.category = query.category;
  if (query.status) filter.status = query.status;
  if (query.search) filter.name = new RegExp(escapeRegex(query.search), 'i');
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
  if (coverage.length) {
    if (query.status === 'retired' || query.status === 'disposed') return [];
    filter.$or = coverage.map(({ status: _s, ...rest }) => rest);
    if (!query.status) filter.status = { $nin: ['retired', 'disposed'] };
  }
  return Asset.find(filter)
    .populate('ownerTeamId', 'name')
    .populate('assignedUserId', 'name email')
    .populate('vendorAccountId', 'name')
    .populate('accountId', 'name')
    .sort({ updatedAt: -1 })
    .lean();
}

export async function createAsset(workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!input.name || !String(input.name).trim()) throw new ApiError(400, 'Name is required');
  if (input.status === 'disposed') throw new ApiError(400, 'A new asset can not start as disposed');
  const tag = input.assetTag && String(input.assetTag).trim() ? String(input.assetTag).trim() : await nextAssetTag(orgOid);
  try {
    const doc = await Asset.create({
      taskflowOrganizationId: orgOid,
      assetTag: tag,
      name: String(input.name).trim(),
      category: input.category ?? 'laptop',
      status: input.status ?? 'in_stock',
      serialNumber: input.serialNumber,
      manufacturer: input.manufacturer,
      deviceModel: input.deviceModel,
      assignedUserId: input.assignedUserId || undefined,
      accountId: input.accountId || undefined,
      vendorAccountId: input.vendorAccountId || undefined,
      purchaseOrderId: input.purchaseOrderId || undefined,
      location: input.location,
      purchaseDate: asDate(input.purchaseDate),
      purchaseCost: Number(input.purchaseCost ?? 0),
      currency: input.currency ?? 'USD',
      warrantyExpiry: asDate(input.warrantyExpiry),
      amcExpiry: asDate(input.amcExpiry),
      ipAddress: input.ipAddress,
      hostname: input.hostname,
      environment: input.environment,
      notes: input.notes,
      ownerTeamId: await checkOwnerTeam(orgOid, input.ownerTeamId),
    });
    return doc.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'Asset tag already exists');
    throw err;
  }
}

export async function updateAsset(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const asset = await Asset.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!asset) throw new ApiError(404, 'Asset not found');
  // A disposed device is kept as it was for audit; disposal itself goes through approval (AUT-211).
  if (asset.status === 'disposed') throw new ApiError(409, `${asset.assetTag} is disposed and kept for audit; it can't be changed`);
  if (input.status === 'disposed') throw new ApiError(400, 'Dispose of a device from Lifecycle, with its method and approval');
  if (asset.disposal?.status === 'pending' && 'status' in input && input.status !== asset.status) throw new ApiError(409, `${asset.assetTag} is waiting for disposal approval`);
  for (const key of ASSET_FIELDS) {
    if (!(key in input)) continue;
    const val = input[key];
    if (key === 'ownerTeamId') asset.ownerTeamId = await checkOwnerTeam(toOrgOid(orgId), val);
    else if (key === 'purchaseCost') (asset as unknown as Record<string, unknown>)[key] = Number(val);
    else (asset as unknown as Record<string, unknown>)[key] = val === '' ? undefined : val;
  }
  if ('purchaseDate' in input) asset.purchaseDate = asDate(input.purchaseDate);
  if ('warrantyExpiry' in input) asset.warrantyExpiry = asDate(input.warrantyExpiry);
  if ('amcExpiry' in input) asset.amcExpiry = asDate(input.amcExpiry);
  await asset.save();
  return asset.toObject();
}

export async function deleteAsset(id: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const existing = await Asset.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('status assetTag').lean();
  if (!existing) throw new ApiError(404, 'Asset not found');
  if (existing.status === 'disposed') throw new ApiError(409, `${existing.assetTag} is disposed and kept for audit; it can't be deleted`);
  const deleted = await Asset.findOneAndDelete({ _id: id, taskflowOrganizationId: toOrgOid(orgId), status: { $ne: 'disposed' } });
  if (!deleted) throw new ApiError(404, 'Asset not found');
  return { deleted: true };
}

// ── Licenses ─────────────────────────────────────────────────────────────────

export async function listLicenses(workspaceId: string | null | undefined, query: { status?: string } = {}) {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (query.status) filter.status = query.status;
  return AssetLicense.find(filter).populate('vendorAccountId', 'name').sort({ renewalDate: 1 }).lean();
}

export async function createLicense(workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!input.name || !String(input.name).trim()) throw new ApiError(400, 'Name is required');
  const doc = await AssetLicense.create({
    taskflowOrganizationId: toOrgOid(orgId),
    name: String(input.name).trim(),
    vendor: input.vendor,
    vendorAccountId: input.vendorAccountId || undefined,
    status: input.status ?? 'active',
    seatsTotal: Number(input.seatsTotal ?? 1),
    seatsUsed: Number(input.seatsUsed ?? 0),
    seatCost: Number(input.seatCost ?? 0),
    billingPeriod: checkBillingPeriod(input.billingPeriod),
    currency: input.currency ?? 'USD',
    renewalDate: asDate(input.renewalDate),
    purchaseOrderId: input.purchaseOrderId || undefined,
    notes: input.notes,
    softwareMatch: input.softwareMatch ? String(input.softwareMatch).trim().slice(0, 100) : undefined,
  });
  return doc.toObject();
}

export async function updateLicense(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const lic = await AssetLicense.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!lic) throw new ApiError(404, 'License not found');
  const fields = ['name', 'vendor', 'vendorAccountId', 'status', 'currency', 'notes', 'softwareMatch'] as const;
  for (const key of fields) if (key in input) (lic as unknown as Record<string, unknown>)[key] = input[key] === '' ? undefined : input[key];
  if ('seatsTotal' in input) lic.seatsTotal = Number(input.seatsTotal);
  if ('seatsUsed' in input) lic.seatsUsed = Number(input.seatsUsed);
  if ('seatCost' in input) lic.seatCost = Number(input.seatCost);
  if ('billingPeriod' in input) lic.billingPeriod = checkBillingPeriod(input.billingPeriod);
  if ('renewalDate' in input) lic.renewalDate = asDate(input.renewalDate);
  await lic.save();
  return lic.toObject();
}

export async function deleteLicense(id: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const deleted = await AssetLicense.findOneAndDelete({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!deleted) throw new ApiError(404, 'License not found');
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
    Asset.find({ taskflowOrganizationId: orgOid }).populate('assignedUserId', 'name').lean(),
    AssetLicense.find({ taskflowOrganizationId: orgOid }).lean(),
  ]);

  const byCategory = ['laptop', 'desktop', 'mobile', 'server', 'network', 'peripheral', 'other'].map((c) => ({
    name: c,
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
  const seatsUsed = licenses.reduce((s, l) => s + (l.seatsUsed ?? 0), 0);
  const annualLicenseSpend = licenseSpend.amount;

  // Items with the most tickets in the last 90 days (AUT-208).
  const frequentFlyers = await import('./cmdb/cmdbTickets').then((m) => m.frequentFlyers(orgOid, 90, 8));

  const licenseUtilization = licenses
    .map((l) => ({
      name: l.name,
      used: l.seatsUsed ?? 0,
      free: Math.max(0, (l.seatsTotal ?? 0) - (l.seatsUsed ?? 0)),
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
      warrantyExpiring: expiringAll.length,
      warrantyExpired: expiredAll.length,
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
