/**
 * Fixed-asset accounting (AUT-212).
 *
 * - Asset classes: depreciation method, useful life, salvage, and the ledger accounts for cost, accumulated
 *   depreciation, the expense, and gain or loss on disposal. A class can be the default for asset categories.
 * - Capitalisation: an asset gets its class, the day it was capitalised and its cost. Devices received on a purchase
 *   order are capitalised on the receipt day at the order line's price when a class is the default for their category.
 * - Monthly runs: a draft is worked out, someone other than who made it approves it, and posting makes one journal per
 *   class and currency (debit depreciation expense, credit accumulated depreciation). A posted run can't be changed.
 * - Disposal: when a disposal is approved, the cost and accumulated depreciation come off, the proceeds go to the bank
 *   account in Books settings, and the difference is the gain or loss.
 * - The fixed-asset register: cost, additions, disposals, depreciation and book value per class, location or
 *   department and currency over a period, with the ledger balances of the class accounts beside it.
 */
import { checkPickValues } from '../../core/pickLists';
import { ASSET_CATEGORY_LIST } from '../assetPickLists';
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { logAudit } from '../../auditLogs/logAudit';
import { LedgerAccount, JournalEntry } from '../../ledger/ledger.models';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { Asset } from '../models/asset.model';
import { AssetClass, DepreciationRun, type IAssetClass } from './depreciation.models';
import { DEPRECIATION_METHODS, chargeThrough, disposalGain, isPeriod, monthOf, monthsBetween, periodEnd, type ClassRule } from './depreciationMath';
import { roundMoney } from '../../../shared/money';

type Ws = string | null | undefined;
type Oid = mongoose.Types.ObjectId;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const isId = (v: unknown) => typeof v === 'string' && mongoose.isValidObjectId(v);
// In the asset's currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const ACCOUNT_FIELDS = {
  assetAccountId: { types: ['asset'], label: 'Asset account' },
  accumulatedAccountId: { types: ['asset'], label: 'Accumulated depreciation account' },
  expenseAccountId: { types: ['expense'], label: 'Depreciation expense account' },
  gainLossAccountId: { types: ['income', 'expense'], label: 'Gain or loss on disposal account' },
} as const;
type AccountField = keyof typeof ACCOUNT_FIELDS;

const ruleOf = (c: Pick<IAssetClass, 'method' | 'usefulLifeMonths' | 'salvagePercent' | 'decliningRatePercent'>): ClassRule => ({
  method: c.method,
  usefulLifeMonths: c.usefulLifeMonths,
  salvagePercent: c.salvagePercent ?? 0,
  decliningRatePercent: c.decliningRatePercent ?? null,
});

// ── Classes ─────────────────────────────────────────────────────────────────

export async function listClasses(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const classes = await AssetClass.find({ taskflowOrganizationId: orgOid }).sort({ name: 1 }).lean();
  const counts = await Asset.aggregate<{ _id: Oid; n: number }>([{ $match: { taskflowOrganizationId: orgOid, assetClassId: { $ne: null } } }, { $group: { _id: '$assetClassId', n: { $sum: 1 } } }]);
  return classes.map((c) => ({ ...c, assetCount: counts.find((x) => String(x._id) === String(c._id))?.n ?? 0 }));
}

export async function saveClass(ws: Ws, input: Record<string, unknown>, userId: string, id?: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const existing = id ? (isId(id) ? await AssetClass.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null) : null;
  if (id && !existing) throw new ApiError(404, 'Asset class not found');
  const doc = existing ?? new AssetClass({ taskflowOrganizationId: orgOid });
  if (input.name !== undefined || !existing) {
    const name = String(input.name ?? '').trim().slice(0, 100);
    if (!name) throw new ApiError(400, 'Name the class');
    doc.name = name;
  }
  if (input.method !== undefined) {
    if (!DEPRECIATION_METHODS.includes(input.method as never)) throw new ApiError(400, `Method must be one of: ${DEPRECIATION_METHODS.join(', ')}`);
    doc.method = input.method as IAssetClass['method'];
  }
  if (input.usefulLifeMonths !== undefined || !existing) {
    const life = Number(input.usefulLifeMonths);
    if (!Number.isInteger(life) || life < 1 || life > 1200) throw new ApiError(400, 'Useful life is a whole number of months from 1 to 1200');
    doc.usefulLifeMonths = life;
  }
  if (input.salvagePercent !== undefined) {
    const s = Number(input.salvagePercent);
    if (!Number.isFinite(s) || s < 0 || s >= 100) throw new ApiError(400, 'Salvage is a percent from 0 to below 100');
    doc.salvagePercent = s;
  }
  if (input.decliningRatePercent !== undefined) {
    const r = input.decliningRatePercent === null || input.decliningRatePercent === '' ? null : Number(input.decliningRatePercent);
    if (r !== null && (!Number.isFinite(r) || r <= 0 || r > 100)) throw new ApiError(400, 'Declining rate is a percent a year, above 0 and up to 100');
    doc.decliningRatePercent = r;
  }
  if (input.categories !== undefined) {
    if (!Array.isArray(input.categories)) throw new ApiError(400, 'Send the categories as a list');
    // The workspace's asset categories (AUT-246); a class keeps one that was switched off since.
    const cats = await checkPickValues(orgOid, ASSET_CATEGORY_LIST, input.categories, doc.categories ?? []);
    // A category has one default class, so a received laptop knows where it goes.
    const clash = await AssetClass.findOne({ taskflowOrganizationId: orgOid, _id: { $ne: doc._id }, categories: { $in: cats } }).select('name categories').lean();
    if (clash) throw new ApiError(409, `${clash.name} is already the default for ${cats.filter((c) => clash.categories.includes(c)).join(', ')}`);
    doc.categories = cats;
  }
  if (input.active !== undefined) doc.active = input.active !== false;
  for (const field of Object.keys(ACCOUNT_FIELDS) as AccountField[]) {
    if (input[field] === undefined) continue;
    if (!input[field]) {
      doc[field] = undefined;
      continue;
    }
    const a = isId(input[field]) ? await LedgerAccount.findOne({ _id: input[field], taskflowOrganizationId: orgOid }).select('type').lean() : null;
    if (!a) throw new ApiError(400, `${ACCOUNT_FIELDS[field].label} is not in this workspace's chart of accounts`);
    if (!(ACCOUNT_FIELDS[field].types as readonly string[]).includes(String(a.type))) throw new ApiError(400, `${ACCOUNT_FIELDS[field].label} must be an ${ACCOUNT_FIELDS[field].types.join(' or ')} account`);
    doc[field] = a._id as Oid;
  }
  // Changing how a class depreciates after it has posted would make the books disagree with the register.
  if (existing && (await DepreciationRun.exists({ taskflowOrganizationId: orgOid, status: 'posted', 'lines.classId': existing._id }))) {
    const changed = ['method', 'usefulLifeMonths', 'salvagePercent', 'decliningRatePercent', 'accumulatedAccountId', 'expenseAccountId'].filter((k) => doc.isModified(k));
    if (changed.length) throw new ApiError(409, `${existing.name} has posted depreciation, so its method, life, salvage and depreciation accounts can't change. Make a new class instead.`);
  }
  try {
    await doc.save();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'A class with that name already exists');
    throw err;
  }
  logAudit({ userId, action: existing ? 'assets.class.update' : 'assets.class.create', resourceType: 'asset_class', resourceId: String(doc._id), meta: { workspaceId: orgId, name: doc.name } });
  return doc.toObject();
}

export async function deleteClass(ws: Ws, id: string, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const c = isId(id) ? await AssetClass.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean() : null;
  if (!c) throw new ApiError(404, 'Asset class not found');
  if (await Asset.exists({ taskflowOrganizationId: orgOid, assetClassId: c._id })) throw new ApiError(409, `${c.name} has assets; turn it off instead`);
  await AssetClass.deleteOne({ _id: c._id });
  logAudit({ userId, action: 'assets.class.delete', resourceType: 'asset_class', resourceId: id, meta: { workspaceId: orgId, name: c.name } });
  return { deleted: true };
}

// ── Capitalisation ──────────────────────────────────────────────────────────

/** Give an asset its class, capitalisation day and cost. Before any depreciation is posted these can still change. */
export async function capitalise(ws: Ws, assetId: string, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const asset = isId(assetId) ? await Asset.findOne({ _id: assetId, taskflowOrganizationId: orgOid }) : null;
  if (!asset) throw new ApiError(404, 'Asset not found');
  if (asset.status === 'disposed') throw new ApiError(409, `${asset.assetTag} is disposed`);
  if ((asset.accumulatedDepreciation ?? 0) > 0 || asset.depreciatedThrough) throw new ApiError(409, `${asset.assetTag} has posted depreciation, so its capitalisation can't change`);
  if (input.classId === null || input.classId === '') {
    asset.assetClassId = undefined;
    asset.capitalisedOn = undefined;
    asset.capitalisedCost = undefined;
  } else {
    const cls = isId(input.classId) ? await AssetClass.findOne({ _id: input.classId, taskflowOrganizationId: orgOid, active: true }).lean() : null;
    if (!cls) throw new ApiError(400, 'Choose an active asset class');
    const on = input.capitalisedOn ? new Date(String(input.capitalisedOn)) : asset.purchaseDate ?? new Date();
    if (Number.isNaN(on.getTime())) throw new ApiError(400, 'Capitalisation date is not a date');
    const cost = input.cost === undefined || input.cost === '' ? Number(asset.purchaseCost ?? 0) : Number(input.cost);
    if (!Number.isFinite(cost) || cost <= 0) throw new ApiError(400, 'Give the cost to capitalise, above zero');
    asset.assetClassId = cls._id as Oid;
    asset.capitalisedOn = on;
    asset.capitalisedCost = round2(cost, asset.currency);
    asset.accumulatedDepreciation = 0;
  }
  await asset.save();
  logAudit({ userId, action: 'assets.capitalise', resourceType: 'asset', resourceId: assetId, meta: { workspaceId: orgId, classId: input.classId ?? null, cost: asset.capitalisedCost, on: asset.capitalisedOn } });
  return asset.toObject();
}

/** Devices received on a purchase order are capitalised on the receipt day when a class is the default for them. */
export async function capitaliseOnReceipt(orgOid: Oid, asset: { _id: unknown; category?: string; purchaseCost?: number; purchaseDate?: Date; currency?: string | null }) {
  if (!(Number(asset.purchaseCost) > 0)) return;
  const cls = await AssetClass.findOne({ taskflowOrganizationId: orgOid, active: true, categories: asset.category }).select('_id').lean();
  if (!cls) return;
  await Asset.updateOne(
    { _id: asset._id, assetClassId: null },
    { $set: { assetClassId: cls._id, capitalisedOn: asset.purchaseDate ?? new Date(), capitalisedCost: round2(Number(asset.purchaseCost), asset.currency), accumulatedDepreciation: 0 } }
  );
}

/** Assets with a cost but no class yet, with the class their category would get. */
export interface UncapitalisedRow {
  _id: string;
  name: string;
  assetTag: string;
  category: string;
  purchaseCost?: number;
  currency?: string;
  purchaseDate?: Date;
  suggestedClass: { _id: string; name: string } | null;
}

export async function uncapitalised(ws: Ws): Promise<UncapitalisedRow[]> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const assets = await Asset.find({ taskflowOrganizationId: orgOid, assetClassId: null, status: { $ne: 'disposed' } })
    .select('name assetTag category purchaseCost currency purchaseDate')
    .sort({ purchaseDate: -1 })
    .limit(1000)
    .lean<Array<{ _id: Oid; name: string; assetTag: string; category: string; purchaseCost?: number; currency?: string; purchaseDate?: Date }>>();
  const classes = await AssetClass.find({ taskflowOrganizationId: orgOid, active: true }).select('name categories').lean<Array<{ _id: Oid; name: string; categories: string[] }>>();
  return assets.map((a) => {
    const c = classes.find((x) => x.categories.includes(a.category));
    return { ...a, _id: String(a._id), suggestedClass: c ? { _id: String(c._id), name: c.name } : null };
  });
}

// ── Runs ────────────────────────────────────────────────────────────────────

async function workOutLines(orgOid: Oid, period: string) {
  const classes = await AssetClass.find({ taskflowOrganizationId: orgOid, active: true }).lean();
  const byClass = new Map(classes.map((c) => [String(c._id), c]));
  const end = periodEnd(period);
  const assets = await Asset.find({
    taskflowOrganizationId: orgOid,
    assetClassId: { $in: classes.map((c) => c._id) },
    capitalisedOn: { $lte: end },
    status: { $ne: 'disposed' },
  })
    .select('name assetTag assetClassId capitalisedOn capitalisedCost accumulatedDepreciation depreciatedThrough currency')
    .lean();
  const lines = [];
  for (const a of assets) {
    const cls = byClass.get(String(a.assetClassId));
    if (!cls || !a.capitalisedOn || !a.capitalisedCost) continue;
    const before = round2(a.accumulatedDepreciation ?? 0, a.currency);
    const r = chargeThrough({ cost: a.capitalisedCost, capitalisedMonth: monthOf(new Date(a.capitalisedOn)), accumulated: before, depreciatedThrough: a.depreciatedThrough }, ruleOf(cls), period, a.currency);
    if (!(r.amount > 0)) continue;
    lines.push({
      assetId: a._id as Oid,
      assetTag: a.assetTag,
      name: a.name,
      classId: cls._id as Oid,
      currency: a.currency || 'USD',
      months: r.months,
      amount: r.amount,
      accumulatedBefore: before,
      accumulatedAfter: r.accumulatedAfter,
      bookValueAfter: round2(a.capitalisedCost - r.accumulatedAfter, a.currency),
    });
  }
  const totals = new Map<string, { classId: Oid; className: string; currency: string; amount: number }>();
  for (const l of lines) {
    const k = `${l.classId}:${l.currency}`;
    const t = totals.get(k) ?? { classId: l.classId, className: byClass.get(String(l.classId))!.name, currency: l.currency, amount: 0 };
    t.amount = round2(t.amount + l.amount, l.currency);
    totals.set(k, t);
  }
  return { lines, totals: [...totals.values()] };
}

/** Work out a draft run for a month. Months after the last posted run only. */
export async function createRun(ws: Ws, periodRaw: unknown, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  if (!isPeriod(periodRaw)) throw new ApiError(400, 'Period is a month like 2026-12');
  const period = periodRaw;
  if (monthsBetween(monthOf(new Date()), period) > 0) throw new ApiError(400, "A run can't be for a month that hasn't started");
  const last = await DepreciationRun.findOne({ taskflowOrganizationId: orgOid, status: 'posted' }).sort({ period: -1 }).select('period').lean();
  if (last && monthsBetween(last.period, period) <= 0) throw new ApiError(409, `Depreciation is posted through ${last.period}; start with a later month`);
  const open = await DepreciationRun.findOne({ taskflowOrganizationId: orgOid, status: { $ne: 'posted' } }).select('period').lean();
  if (open) throw new ApiError(409, `The run for ${open.period} is not posted yet; post or delete it first`);
  const { lines, totals } = await workOutLines(orgOid, period);
  try {
    const run = await DepreciationRun.create({ taskflowOrganizationId: orgOid, period, lines, totals, createdBy: oid(userId) });
    logAudit({ userId, action: 'assets.depreciation.draft', resourceType: 'depreciation_run', resourceId: String(run._id), meta: { workspaceId: orgId, period, assets: lines.length } });
    return getRun(ws, String(run._id));
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `A run for ${period} already exists`);
    throw err;
  }
}

async function loadRun(orgOid: Oid, id: string) {
  const run = isId(id) ? await DepreciationRun.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!run) throw new ApiError(404, 'Depreciation run not found');
  return run;
}

/** Work a draft out again (after capitalising more assets, say). Approval is cleared. */
export async function refreshRun(ws: Ws, id: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const run = await loadRun(orgOid, id);
  if (run.status === 'posted' || run.status === 'posting') throw new ApiError(409, 'A posted run is locked');
  const { lines, totals } = await workOutLines(orgOid, run.period);
  run.set({ lines, totals, status: 'draft', approvedBy: undefined, approvedAt: undefined, createdBy: oid(userId) });
  await run.save();
  return getRun(ws, id);
}

export async function approveRun(ws: Ws, id: string, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const run = await loadRun(orgOid, id);
  if (run.status !== 'draft') throw new ApiError(409, `The run for ${run.period} is ${run.status}`);
  if (String(run.createdBy) === userId) throw new ApiError(403, 'Someone other than who worked out the run must approve it');
  const won = await DepreciationRun.updateOne({ _id: run._id, status: 'draft', createdBy: run.createdBy }, { $set: { status: 'approved', approvedBy: oid(userId), approvedAt: new Date() } });
  if (!won.modifiedCount) throw new ApiError(409, 'This run has just changed; open it again');
  logAudit({ userId, action: 'assets.depreciation.approve', resourceType: 'depreciation_run', resourceId: id, meta: { workspaceId: orgId, period: run.period } });
  return getRun(ws, id);
}

/**
 * Post an approved run: one journal per class and currency, then each asset's accumulated depreciation moves on. A run
 * left part-posted by an error can be posted again: journals already made are found by their source and not repeated.
 */
export async function postRun(ws: Ws, id: string, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const run = await loadRun(orgOid, id);
  if (run.status !== 'approved' && run.status !== 'posting') throw new ApiError(409, run.status === 'posted' ? `The run for ${run.period} is already posted` : 'Approve the run before posting it');
  const classes = new Map((await AssetClass.find({ _id: { $in: run.totals.map((t) => t.classId) } }).lean()).map((c) => [String(c._id), c]));
  const missing = run.totals.map((t) => classes.get(String(t.classId))).filter((c) => !c?.expenseAccountId || !c?.accumulatedAccountId);
  if (missing.length) throw new ApiError(400, `Choose the depreciation expense and accumulated depreciation accounts for ${[...new Set(missing.map((c) => c?.name ?? 'a deleted class'))].join(', ')}`);
  if (run.status === 'approved') {
    // Nothing moved since the draft: each asset still has the depreciation the draft started from.
    const now = await Asset.find({ _id: { $in: run.lines.map((l) => l.assetId) } }).select('accumulatedDepreciation status').lean();
    const moved = run.lines.filter((l) => {
      const a = now.find((x) => String(x._id) === String(l.assetId));
      return !a || a.status === 'disposed' || round2(a.accumulatedDepreciation ?? 0, l.currency) !== round2(l.accumulatedBefore, l.currency);
    });
    if (moved.length) throw new ApiError(409, `${moved.map((l) => l.assetTag).slice(0, 5).join(', ')} changed since this run was worked out. Work it out again and approve it.`);
    const claimed = await DepreciationRun.updateOne({ _id: run._id, status: 'approved' }, { $set: { status: 'posting' } });
    if (!claimed.modifiedCount) throw new ApiError(409, 'This run is already being posted');
  }
  const { createJournal } = await import('../../ledger/ledger.service');
  const date = periodEnd(run.period);
  for (const t of run.totals) {
    const cls = classes.get(String(t.classId))!;
    const sourceId = `${run._id}:${t.classId}:${t.currency}`;
    let entry = await createJournal(
      orgId,
      {
        date,
        memo: `Depreciation ${run.period}: ${cls.name}`,
        currency: t.currency,
        lines: [
          { accountId: String(cls.expenseAccountId), debit: t.amount, description: `Depreciation ${run.period}` },
          { accountId: String(cls.accumulatedAccountId), credit: t.amount, description: `Depreciation ${run.period}` },
        ],
        sourceType: 'depreciation',
        sourceId,
      },
      userId
    );
    entry ??= (await JournalEntry.findOne({ taskflowOrganizationId: orgOid, sourceType: 'depreciation', sourceId, status: 'posted' }).lean()) as never;
    if (entry) await DepreciationRun.updateOne({ _id: run._id, 'totals.classId': t.classId, 'totals.currency': t.currency }, { $set: { 'totals.$.journalId': (entry as { _id: Oid })._id, 'totals.$.journalNumber': (entry as { number: string }).number } });
  }
  for (const l of run.lines) {
    await Asset.updateOne(
      { _id: l.assetId, accumulatedDepreciation: l.accumulatedBefore },
      { $set: { accumulatedDepreciation: l.accumulatedAfter, depreciatedThrough: run.period } }
    );
  }
  await DepreciationRun.updateOne({ _id: run._id }, { $set: { status: 'posted', postedBy: oid(userId), postedAt: new Date() } });
  logAudit({ userId, action: 'assets.depreciation.post', resourceType: 'depreciation_run', resourceId: id, meta: { workspaceId: orgId, period: run.period, totals: run.totals.map((t) => ({ class: t.className, currency: t.currency, amount: t.amount })) } });
  return getRun(ws, id);
}

export async function deleteRun(ws: Ws, id: string, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const run = await loadRun(orgOid, id);
  if (run.status === 'posted' || run.status === 'posting') throw new ApiError(409, 'A posted run is locked');
  await DepreciationRun.deleteOne({ _id: run._id, status: { $in: ['draft', 'approved'] } });
  logAudit({ userId, action: 'assets.depreciation.delete', resourceType: 'depreciation_run', resourceId: id, meta: { workspaceId: orgId, period: run.period } });
  return { deleted: true };
}

export async function listRuns(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const runs = await DepreciationRun.find({ taskflowOrganizationId: orgOid }).select('period status totals createdBy approvedBy postedAt createdAt').populate('createdBy', 'name').populate('approvedBy', 'name').sort({ period: -1 }).limit(120).lean();
  return runs.map((r) => ({ ...r, assets: undefined }));
}

export async function getRun(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const run = isId(id) ? await DepreciationRun.findOne({ _id: id, taskflowOrganizationId: orgOid }).populate('createdBy', 'name').populate('approvedBy', 'name').populate('postedBy', 'name').lean() : null;
  if (!run) throw new ApiError(404, 'Depreciation run not found');
  return run;
}

// ── Disposal ────────────────────────────────────────────────────────────────

/**
 * Post a disposal (called when it is approved): debit accumulated depreciation and the proceeds, credit the asset's
 * cost, and the difference to gain or loss. Records the journal, or why none was posted, on the asset.
 */
export async function postDisposal(orgId: string, assetId: string, userId: string): Promise<void> {
  const orgOid = toOrgOid(orgId);
  const asset = await Asset.findOne({ _id: assetId, taskflowOrganizationId: orgOid }).lean();
  if (!asset?.disposal || asset.disposal.status !== 'approved') return;
  const note = (postingNote: string) => Asset.updateOne({ _id: asset._id }, { $set: { 'disposal.postingNote': postingNote } });
  if (!asset.assetClassId || !asset.capitalisedCost) return void (await note('Not capitalised, so nothing was posted to the ledger'));
  const cls = await AssetClass.findById(asset.assetClassId).lean();
  if (!cls?.assetAccountId || !cls.accumulatedAccountId || !cls.gainLossAccountId) {
    return void (await note(`Not posted: choose the asset, accumulated depreciation and gain or loss accounts for ${cls?.name ?? 'its class'}`));
  }
  const currency = asset.currency || 'USD';
  const proceeds = round2(Number(asset.disposal.value ?? 0), currency);
  if (proceeds > 0 && (asset.disposal.currency || currency) !== currency) return void (await note(`Not posted: the proceeds are in ${asset.disposal.currency}, the asset in ${currency}`));
  const { createJournal, getAccountsSettings } = await import('../../ledger/ledger.service');
  const bank = proceeds > 0 ? (await getAccountsSettings(orgId)).accountMap.bank : undefined;
  if (proceeds > 0 && !bank) return void (await note('Not posted: choose a bank account in Books settings for the proceeds'));
  const cost = round2(asset.capitalisedCost, currency);
  const accumulated = round2(asset.accumulatedDepreciation ?? 0, currency);
  const gain = disposalGain(cost, accumulated, proceeds, currency);
  const what = `Disposal of ${asset.name} (${asset.assetTag})`;
  const lines = [
    ...(accumulated > 0 ? [{ accountId: String(cls.accumulatedAccountId), debit: accumulated, description: what }] : []),
    ...(proceeds > 0 ? [{ accountId: String(bank), debit: proceeds, description: `${what}: proceeds` }] : []),
    { accountId: String(cls.assetAccountId), credit: cost, description: what },
    ...(gain > 0 ? [{ accountId: String(cls.gainLossAccountId), credit: gain, description: `${what}: gain` }] : gain < 0 ? [{ accountId: String(cls.gainLossAccountId), debit: -gain, description: `${what}: loss` }] : []),
  ];
  try {
    const entry = await createJournal(orgId, { date: asset.disposal.disposedOn ?? new Date(), memo: what, currency, lines, sourceType: 'asset_disposal', sourceId: String(asset._id) }, userId);
    const posted = entry ?? (await JournalEntry.findOne({ taskflowOrganizationId: orgOid, sourceType: 'asset_disposal', sourceId: String(asset._id), status: 'posted' }).lean());
    await Asset.updateOne({ _id: asset._id }, { $set: { 'disposal.journalId': (posted as { _id: Oid } | null)?._id, 'disposal.gainOrLoss': gain }, $unset: { 'disposal.postingNote': 1 } });
  } catch (err) {
    await note(`Not posted: ${(err as Error).message}`.slice(0, 500));
  }
}

// ── The register ────────────────────────────────────────────────────────────

type GroupBy = 'class' | 'location' | 'department';

/**
 * The fixed-asset register for months `from` through `to`, grouped by class, location or department, per currency:
 * cost at the start, additions, disposals and cost at the end; depreciation at the start, in the period, taken off on
 * disposal and at the end; and book value. Beside it, the ledger balances of the classes' accounts at the end.
 */
export async function register(ws: Ws, q: { from?: unknown; to?: unknown; groupBy?: unknown }) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const to = isPeriod(q.to) ? q.to : monthOf(new Date());
  const from = isPeriod(q.from) ? q.from : `${to.slice(0, 4)}-01`;
  if (monthsBetween(from, to) < 0) throw new ApiError(400, 'The start month is after the end month');
  const groupBy: GroupBy = q.groupBy === 'location' || q.groupBy === 'department' ? q.groupBy : 'class';
  const [classes, assets, runs] = await Promise.all([
    AssetClass.find({ taskflowOrganizationId: orgOid }).lean(),
    Asset.find({ taskflowOrganizationId: orgOid, assetClassId: { $ne: null } }).select('name assetTag assetClassId capitalisedOn capitalisedCost currency location assignedUserId status disposal').lean(),
    DepreciationRun.find({ taskflowOrganizationId: orgOid, status: 'posted', period: { $lte: to } }).select('period lines.assetId lines.amount').lean(),
  ]);
  const classById = new Map(classes.map((c) => [String(c._id), c]));
  // Depreciation per asset before the period and within it, from posted runs.
  const before = new Map<string, number>();
  const within = new Map<string, number>();
  for (const r of runs) {
    const target = monthsBetween(r.period, from) > 0 ? before : within;
    for (const l of r.lines) target.set(String(l.assetId), round2((target.get(String(l.assetId)) ?? 0) + l.amount, l.currency));
  }
  let departments = new Map<string, string>();
  if (groupBy === 'department') {
    const emps = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $in: assets.map((a) => a.assignedUserId).filter(Boolean) } }).select('userId department').lean();
    departments = new Map(emps.map((e) => [String(e.userId), String((e as { department?: string }).department ?? '') || 'No department']));
  }
  type Row = { group: string; currency: string; openingCost: number; additions: number; disposals: number; closingCost: number; openingDepreciation: number; depreciation: number; disposedDepreciation: number; closingDepreciation: number; bookValue: number; assets: number };
  const rows = new Map<string, Row>();
  for (const a of assets) {
    if (!a.capitalisedOn || !a.capitalisedCost) continue;
    const capMonth = monthOf(new Date(a.capitalisedOn));
    if (monthsBetween(capMonth, to) < 0) continue; // capitalised after the period
    const disposedOn = a.status === 'disposed' && a.disposal?.disposedOn ? monthOf(new Date(a.disposal.disposedOn)) : null;
    if (disposedOn && monthsBetween(disposedOn, from) > 0) continue; // gone before the period
    const group =
      groupBy === 'class' ? classById.get(String(a.assetClassId))?.name ?? 'Unknown class' : groupBy === 'location' ? a.location || 'No location' : a.assignedUserId ? departments.get(String(a.assignedUserId)) ?? 'No department' : 'In stock';
    const currency = a.currency || 'USD';
    const key = `${group}\u0000${currency}`;
    const row = rows.get(key) ?? { group, currency, openingCost: 0, additions: 0, disposals: 0, closingCost: 0, openingDepreciation: 0, depreciation: 0, disposedDepreciation: 0, closingDepreciation: 0, bookValue: 0, assets: 0 };
    const cost = a.capitalisedCost;
    const added = monthsBetween(from, capMonth) >= 0;
    const goneInPeriod = Boolean(disposedOn && monthsBetween(disposedOn, to) >= 0);
    const accBefore = before.get(String(a._id)) ?? 0;
    const accWithin = within.get(String(a._id)) ?? 0;
    if (added) row.additions += cost;
    else row.openingCost += cost;
    row.openingDepreciation += accBefore;
    row.depreciation += accWithin;
    if (goneInPeriod) {
      row.disposals += cost;
      row.disposedDepreciation += accBefore + accWithin;
    } else row.assets += 1;
    rows.set(key, row);
  }
  const out = [...rows.values()].map((r) => {
    const closingCost = round2(r.openingCost + r.additions - r.disposals, r.currency);
    const closingDepreciation = round2(r.openingDepreciation + r.depreciation - r.disposedDepreciation, r.currency);
    return {
      ...r,
      openingCost: round2(r.openingCost, r.currency),
      additions: round2(r.additions, r.currency),
      disposals: round2(r.disposals, r.currency),
      openingDepreciation: round2(r.openingDepreciation, r.currency),
      depreciation: round2(r.depreciation, r.currency),
      disposedDepreciation: round2(r.disposedDepreciation, r.currency),
      closingCost,
      closingDepreciation,
      bookValue: round2(closingCost - closingDepreciation, r.currency),
    };
  });
  out.sort((x, y) => x.group.localeCompare(y.group) || x.currency.localeCompare(y.currency));

  // Ledger check: the class accounts' balances at the end of the period, in the base currency, against the register.
  const { balances } = await import('../../ledger/ledger.service');
  const b = await balances(orgOid, periodEnd(to));
  const check: Array<{ account: string; kind: 'cost' | 'accumulated depreciation'; ledger: number; register: number; difference: number }> = [];
  const byAccount = new Map<string, { kind: 'cost' | 'accumulated depreciation'; register: number }>();
  const closingByClass = new Map<string, { cost: number; acc: number }>();
  for (const a of assets) {
    if (!a.capitalisedOn || !a.capitalisedCost || (a.currency || 'USD') !== b.baseCurrency) continue;
    if (monthsBetween(monthOf(new Date(a.capitalisedOn)), to) < 0) continue;
    const disposedOn = a.status === 'disposed' && a.disposal?.disposedOn ? monthOf(new Date(a.disposal.disposedOn)) : null;
    if (disposedOn && monthsBetween(disposedOn, to) >= 0) continue;
    const c = closingByClass.get(String(a.assetClassId)) ?? { cost: 0, acc: 0 };
    c.cost += a.capitalisedCost;
    c.acc += (before.get(String(a._id)) ?? 0) + (within.get(String(a._id)) ?? 0);
    closingByClass.set(String(a.assetClassId), c);
  }
  for (const [classId, c] of closingByClass) {
    const cls = classById.get(classId);
    if (cls?.assetAccountId) {
      const k = String(cls.assetAccountId);
      byAccount.set(k, { kind: 'cost', register: round2((byAccount.get(k)?.register ?? 0) + c.cost, b.baseCurrency) });
    }
    if (cls?.accumulatedAccountId) {
      const k = String(cls.accumulatedAccountId);
      byAccount.set(k, { kind: 'accumulated depreciation', register: round2((byAccount.get(k)?.register ?? 0) + c.acc, b.baseCurrency) });
    }
  }
  for (const [accountId, v] of byAccount) {
    const row = b.rows.find((r) => r.accountId === accountId);
    if (!row) continue;
    // Accumulated depreciation is a credit balance on an asset account: as a positive number it is the credit side.
    const ledger = v.kind === 'cost' ? row.balance : round2(-row.balance, b.baseCurrency);
    check.push({ account: `${row.code} ${row.name}`, kind: v.kind, ledger, register: v.register, difference: round2(ledger - v.register, b.baseCurrency) });
  }
  return { from, to, groupBy, baseCurrency: b.baseCurrency, rows: out, ledgerCheck: check };
}
