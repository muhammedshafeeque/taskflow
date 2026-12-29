/**
 * Sales territories (AUT-47).
 *
 * A territory is a named slice of the market with matching rules (countries, regions, industries, company
 * sizes; an empty list matches anything) and the people and teams who own it. Territories are kept in order:
 * a lead belongs to the first territory it matches. A deal takes its lead's territory, or else is matched on
 * its account. Someone can also set a record's territory by hand; that choice then sticks until cleared.
 *
 * Territory owners (listed people, and members and leads of listed teams) reach the territory's leads and
 * deals when they hold the "territory" CRM scope, on top of their own/team/department reach (crmScope.ts).
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { countryInList, regionInList, type PlaceFacts } from '../../core/referenceData/places';
import { industryInList } from '../industries';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmLead } from '../models/crmLead.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CRM_LEAD_COMPANY_SIZES } from '../leads/leads.constants';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { CrmLeadAssignment } from '../leads/leadAssignment';
import { pickListOptions } from '../../core/pickLists';
import '../crmPickLists';

type Oid = mongoose.Types.ObjectId;
type Ws = string | null | undefined;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const isId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

export const TERRITORY_FIELDS = ['countries', 'regions', 'industries', 'companySizes'] as const;
type TerritoryField = (typeof TERRITORY_FIELDS)[number];
export type TerritoryMatch = Record<TerritoryField, string[]>;

// ── Model ─────────────────────────────────────────────────────────────────

export interface ICrmTerritory {
  taskflowOrganizationId: Oid;
  name: string;
  description?: string;
  color?: string;
  order: number;
  active: boolean;
  match: TerritoryMatch;
  ownerIds: Oid[];
  teamIds: Oid[];
  createdBy?: Oid;
  createdAt?: Date;
  updatedAt?: Date;
}

const territorySchema = new Schema<ICrmTerritory>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    color: { type: String, trim: true },
    /** Lower comes first: a record belongs to the first territory it matches. */
    order: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    match: { type: new Schema(Object.fromEntries(TERRITORY_FIELDS.map((f) => [f, { type: [String], default: [] }])), { _id: false }), default: () => ({}) },
    ownerIds: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    teamIds: { type: [Schema.Types.ObjectId], ref: 'ResourceTeam', default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
territorySchema.index({ taskflowOrganizationId: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
territorySchema.index({ taskflowOrganizationId: 1, ownerIds: 1 });
territorySchema.index({ taskflowOrganizationId: 1, teamIds: 1 });

export const CrmTerritory = mongoose.model<ICrmTerritory>('CrmTerritory', territorySchema);

// ── Matching (pure) ───────────────────────────────────────────────────────

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

export type TerritoryFacts = PlaceFacts & { industry?: string | null; industryCode?: string | null; companySize?: string | null };

/**
 * Countries and regions match on codes first (AUT-258, AUT-259): a territory for "UAE" or "AE" takes a lead saved as
 * "United Arab Emirates", and one for "Kerala" a lead saved as "KL". Text that matches no code is compared as text.
 */
export function territoryMatches(match: Partial<TerritoryMatch>, facts: TerritoryFacts): boolean {
  const has = (list: string[] | undefined, value: unknown) => !list?.length || list.map(norm).includes(norm(value));
  return countryInList(match.countries, facts) && regionInList(match.regions, facts) && industryInList(match.industries, facts) && has(match.companySizes, facts.companySize);
}

/** The first active territory (in order) the facts match, or null. */
export function pickTerritory<T extends { _id: unknown; active?: boolean; match?: Partial<TerritoryMatch> }>(territories: T[], facts: TerritoryFacts): T | null {
  return territories.find((t) => t.active !== false && territoryMatches(t.match ?? {}, facts)) ?? null;
}

function normalizeInput(input: Record<string, unknown>, partial: boolean, companySizes: readonly string[] = CRM_LEAD_COMPANY_SIZES) {
  const out: Record<string, unknown> = {};
  if (!partial || input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 80);
    if (!name) throw new ApiError(400, 'Give the territory a name');
    out.name = name;
  }
  if (input.description !== undefined) out.description = String(input.description ?? '').trim().slice(0, 500);
  if (input.color !== undefined) out.color = String(input.color ?? '').trim().slice(0, 40);
  if (input.active !== undefined) out.active = input.active !== false;
  if (input.match !== undefined) {
    const m = (input.match ?? {}) as Record<string, unknown>;
    const match = Object.fromEntries(
      TERRITORY_FIELDS.map((f) => [f, [...new Set(((Array.isArray(m[f]) ? m[f] : []) as unknown[]).map((v) => String(v ?? '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200)])
    ) as TerritoryMatch;
    const bad = match.companySizes.find((s) => !companySizes.includes(s));
    if (bad) throw new ApiError(400, `Unknown company size ${bad}`);
    out.match = match;
  }
  for (const f of ['ownerIds', 'teamIds'] as const) {
    if (input[f] !== undefined) out[f] = [...new Set(((Array.isArray(input[f]) ? input[f] : []) as unknown[]).map(String))].filter(isId).map(oid);
  }
  return out;
}

// ── CRUD ──────────────────────────────────────────────────────────────────

export async function listTerritories(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const rows = await CrmTerritory.find({ taskflowOrganizationId: orgOid })
    .populate('ownerIds', 'name email')
    .populate('teamIds', 'name')
    .sort({ order: 1, name: 1 })
    .lean();
  const [leadCounts, dealCounts] = await Promise.all([
    CrmLead.aggregate<{ _id: Oid; n: number }>([{ $match: { taskflowOrganizationId: orgOid, territoryId: { $ne: null } } }, { $group: { _id: '$territoryId', n: { $sum: 1 } } }]),
    CrmDeal.aggregate<{ _id: Oid; n: number }>([{ $match: { taskflowOrganizationId: orgOid, territoryId: { $ne: null } } }, { $group: { _id: '$territoryId', n: { $sum: 1 } } }]),
  ]);
  const n = (list: { _id: Oid; n: number }[], id: unknown) => list.find((c) => String(c._id) === String(id))?.n ?? 0;
  return rows.map((t) => ({ ...t, leadCount: n(leadCounts, t._id), dealCount: n(dealCounts, t._id) }));
}

async function assertTeams(orgOid: Oid, teamIds?: unknown) {
  const ids = (teamIds as Oid[] | undefined) ?? [];
  if (!ids.length) return;
  const found = await ResourceTeam.countDocuments({ _id: { $in: ids }, taskflowOrganizationId: orgOid });
  if (found !== ids.length) throw new ApiError(400, 'A team is not in this workspace');
}

/** The workspace's company sizes (AUT-245). */
const sizesOf = async (orgOid: mongoose.Types.ObjectId) => (await pickListOptions(orgOid, 'crm.company_size')).map((o) => o.key);

const duplicateName = (err: unknown) => (err as { code?: number })?.code === 11000;

export async function createTerritory(ws: Ws, input: Record<string, unknown>, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const data = normalizeInput(input, false, await sizesOf(orgOid));
  await assertTeams(orgOid, data.teamIds);
  const last = await CrmTerritory.findOne({ taskflowOrganizationId: orgOid }).sort({ order: -1 }).select('order').lean();
  try {
    const doc = await CrmTerritory.create({ ...data, taskflowOrganizationId: orgOid, order: (last?.order ?? -1) + 1, createdBy: isId(actorId) ? oid(actorId) : undefined });
    await recalculateTerritories(String(orgOid));
    return doc.toObject();
  } catch (err) {
    if (duplicateName(err)) throw new ApiError(409, 'A territory with this name already exists');
    throw err;
  }
}

export async function updateTerritory(ws: Ws, id: string, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(id)) throw new ApiError(404, 'Territory not found');
  const data = normalizeInput(input, true, await sizesOf(orgOid));
  await assertTeams(orgOid, data.teamIds);
  try {
    const doc = await CrmTerritory.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, { $set: data }, { new: true }).lean();
    if (!doc) throw new ApiError(404, 'Territory not found');
    if (data.match !== undefined || data.active !== undefined) await recalculateTerritories(String(orgOid));
    return doc;
  } catch (err) {
    if (duplicateName(err)) throw new ApiError(409, 'A territory with this name already exists');
    throw err;
  }
}

/** Set the matching order from a list of ids (first = checked first). */
export async function reorderTerritories(ws: Ws, ids: unknown) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(isId);
  await Promise.all(list.map((id, i) => CrmTerritory.updateOne({ _id: id, taskflowOrganizationId: orgOid }, { $set: { order: i } })));
  await recalculateTerritories(String(orgOid));
  return listTerritories(String(orgOid));
}

/** Deleting a territory clears it from leads and deals (hand-set ones too) and from assignment rules. */
export async function deleteTerritory(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(id)) throw new ApiError(404, 'Territory not found');
  const doc = await CrmTerritory.findOneAndDelete({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!doc) throw new ApiError(404, 'Territory not found');
  const clear = { $unset: { territoryId: 1, territoryManual: 1 } };
  await Promise.all([
    CrmLead.updateMany({ taskflowOrganizationId: orgOid, territoryId: doc._id }, clear),
    CrmDeal.updateMany({ taskflowOrganizationId: orgOid, territoryId: doc._id }, clear),
    CrmLeadAssignment.updateOne({ taskflowOrganizationId: orgOid }, { $pull: { 'rules.$[].match.territories': String(doc._id) } }),
  ]);
  await recalculateTerritories(String(orgOid));
  return { ok: true };
}

// ── Working out a record's territory ──────────────────────────────────────

async function activeTerritories(orgOid: Oid) {
  return CrmTerritory.find({ taskflowOrganizationId: orgOid, active: true }).select('match active order').sort({ order: 1, name: 1 }).lean();
}

/** The territory a lead with these details falls in (null = none). */
export async function territoryForLead(ws: Ws, facts: TerritoryFacts): Promise<Oid | null> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const t = pickTerritory(await activeTerritories(orgOid), facts);
  return t ? (t._id as Oid) : null;
}

/** A territory chosen by hand must exist in the workspace. */
export async function assertTerritory(ws: Ws, id: unknown): Promise<Oid> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(id) || !(await CrmTerritory.exists({ _id: id, taskflowOrganizationId: orgOid }))) throw new ApiError(400, 'Territory not found');
  return oid(id);
}

/** A deal's territory: its lead's, else matched on its account's industry. Hand-set territories are left alone. */
export async function syncDealTerritory(dealId: unknown): Promise<void> {
  const deal = await CrmDeal.findById(dealId).select('taskflowOrganizationId leadId accountId territoryId territoryManual').lean();
  if (!deal || deal.territoryManual) return;
  let territoryId: Oid | null = null;
  if (deal.leadId) {
    const lead = await CrmLead.findById(deal.leadId).select('territoryId').lean();
    territoryId = (lead?.territoryId as Oid | undefined) ?? null;
  }
  if (!territoryId && deal.accountId) {
    const account = await CrmAccount.findById(deal.accountId).select('industry industryCode').lean();
    if (account) territoryId = await territoryForLead(String(deal.taskflowOrganizationId), { industry: account.industry, industryCode: account.industryCode });
  }
  if (String(territoryId ?? '') !== String(deal.territoryId ?? '')) {
    await CrmDeal.updateOne({ _id: deal._id }, territoryId ? { $set: { territoryId } } : { $unset: { territoryId: 1 } });
  }
}

/** Re-match every lead and deal of the workspace that wasn't set by hand. Returns how many changed. */
export async function recalculateTerritories(ws: Ws): Promise<{ leads: number; deals: number }> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const territories = await activeTerritories(orgOid);
  let leads = 0;
  const leadOps: mongoose.AnyBulkWriteOperation[] = [];
  const cursor = CrmLead.find({ taskflowOrganizationId: orgOid, territoryManual: { $ne: true } }).select('country countryCode region regionCode industry industryCode companySize territoryId').lean().cursor();
  for await (const l of cursor) {
    const t = pickTerritory(territories, l);
    const next = t ? String(t._id) : '';
    if (next === String(l.territoryId ?? '')) continue;
    leads++;
    leadOps.push({ updateOne: { filter: { _id: l._id }, update: next ? { $set: { territoryId: oid(next) } } : { $unset: { territoryId: 1 } } } });
    if (leadOps.length >= 500) await CrmLead.bulkWrite(leadOps.splice(0) as never);
  }
  if (leadOps.length) await CrmLead.bulkWrite(leadOps as never);

  // Deals follow their lead, else their account's industry (same rule as syncDealTerritory, in bulk).
  const deals = await CrmDeal.find({ taskflowOrganizationId: orgOid, territoryManual: { $ne: true } }).select('leadId accountId territoryId').lean();
  const leadIds = [...new Set(deals.map((d) => String(d.leadId ?? '')).filter(Boolean))];
  const accountIds = [...new Set(deals.map((d) => String(d.accountId ?? '')).filter(Boolean))];
  const [leadRows, accountRows] = await Promise.all([
    CrmLead.find({ _id: { $in: leadIds.map(oid) } }).select('territoryId').lean(),
    CrmAccount.find({ _id: { $in: accountIds.map(oid) } }).select('industry industryCode').lean(),
  ]);
  const leadTerritory = new Map(leadRows.map((l) => [String(l._id), l.territoryId ? String(l.territoryId) : '']));
  const accountTerritory = new Map(accountRows.map((a) => [String(a._id), String(pickTerritory(territories, { industry: a.industry, industryCode: a.industryCode })?._id ?? '')]));
  let dealChanges = 0;
  const dealOps: mongoose.AnyBulkWriteOperation[] = [];
  for (const d of deals) {
    const next = (d.leadId && leadTerritory.get(String(d.leadId))) || (d.accountId && accountTerritory.get(String(d.accountId))) || '';
    if (next === String(d.territoryId ?? '')) continue;
    dealChanges++;
    dealOps.push({ updateOne: { filter: { _id: d._id }, update: next ? { $set: { territoryId: oid(next) } } : { $unset: { territoryId: 1 } } } });
  }
  for (let i = 0; i < dealOps.length; i += 500) await CrmDeal.bulkWrite(dealOps.slice(i, i + 500) as never);
  return { leads, deals: dealChanges };
}

/** Territories a person owns: listed directly, or through a team they are a member or the lead of. */
export async function territoriesOwnedBy(orgOid: Oid, userId: string): Promise<string[]> {
  if (!isId(userId)) return [];
  const teams = await ResourceTeam.find({ taskflowOrganizationId: orgOid, $or: [{ memberIds: oid(userId) }, { leadId: oid(userId) }] }).distinct('_id');
  const ids = await CrmTerritory.find({ taskflowOrganizationId: orgOid, $or: [{ ownerIds: oid(userId) }, { teamIds: { $in: teams } }] }).distinct('_id');
  return ids.map(String);
}
