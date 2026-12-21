/**
 * Training, storing and using the learned lead score (AUT-114). See leadScore.ts for the model itself.
 *
 * A closed lead is won when it was converted and its deal was won; lost when it was marked unqualified, or converted
 * and its deal was lost. Converted leads whose deal is still open teach nothing yet.
 */
import mongoose, { Schema } from 'mongoose';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmLead } from '../models/crmLead.model';
import { computeLeadScore, OPEN_LEAD_STATUSES } from '../leads/leads.constants';
import { ApiError } from '../../../utils/ApiError';
import {
  factorsOf, isUsable, MIN_CLOSED, qualityOf, reasonsOf, scoreLead, trainLeadModel,
  type Counts, type Example, type LeadFacts, type ModelQuality, type Reason,
} from './leadScore';

/** Activities that count as having reached the lead. */
const CONTACT_TYPES = ['call', 'meeting', 'email', 'demo'];
/** Closed leads looked at, newest first. */
const MAX_EXAMPLES = 5000;

interface IModelDoc {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  closed: number;
  won: number;
  counts: Counts;
  quality: ModelQuality;
  trainedAt: Date;
}
const modelSchema = new Schema<IModelDoc>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    closed: { type: Number, default: 0 },
    won: { type: Number, default: 0 },
    counts: { type: Schema.Types.Mixed, default: {} },
    quality: { type: Schema.Types.Mixed, default: {} },
    trainedAt: { type: Date, required: true },
  },
  { minimize: false }
);
export const CrmLeadScoreModel = mongoose.model<IModelDoc>('CrmLeadScoreModel', modelSchema);

type LeadRow = LeadFacts & { _id: mongoose.Types.ObjectId; status?: string; dealId?: mongoose.Types.ObjectId | null; contactEmail?: string; companyName?: string; website?: string; serviceInterest?: string[]; jobTitle?: string };

/** When each lead was first reached by a call, email, meeting or demo. */
export async function firstContacts(orgOid: mongoose.Types.ObjectId, leadIds: mongoose.Types.ObjectId[]): Promise<Map<string, Date>> {
  if (!leadIds.length) return new Map();
  const rows = await CrmActivity.aggregate<{ _id: mongoose.Types.ObjectId; at: Date }>([
    { $match: { taskflowOrganizationId: orgOid, relatedType: 'lead', relatedId: { $in: leadIds }, type: { $in: CONTACT_TYPES } } },
    { $group: { _id: '$relatedId', at: { $min: { $ifNull: ['$completedAt', '$createdAt'] } } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.at]));
}

const LEAD_FIELDS = 'status source industry companySize estimatedBudget territoryId timeline decisionRole additionalContacts rfpReceived createdAt dealId';

/** Closed leads as won or lost, with their factor values. */
export async function examplesFor(orgOid: mongoose.Types.ObjectId): Promise<Example[]> {
  const leads = (await CrmLead.find({ taskflowOrganizationId: orgOid, status: { $in: ['converted', 'unqualified'] } })
    .select(LEAD_FIELDS)
    .sort({ updatedAt: -1 })
    .limit(MAX_EXAMPLES)
    .lean()) as unknown as LeadRow[];
  const converted = leads.filter((l) => l.status === 'converted');
  const deals = await CrmDeal.find({
    taskflowOrganizationId: orgOid,
    $or: [{ _id: { $in: converted.map((l) => l.dealId).filter(Boolean) } }, { leadId: { $in: converted.map((l) => l._id) } }],
  }).select('status leadId').lean();
  const dealStatus = new Map<string, string>();
  for (const d of deals) {
    dealStatus.set(String(d._id), d.status);
    if (d.leadId) dealStatus.set(`lead:${d.leadId}`, d.status);
  }
  const contacts = await firstContacts(orgOid, leads.map((l) => l._id));
  const out: Example[] = [];
  for (const l of leads) {
    let won: boolean | null = null;
    if (l.status === 'unqualified') won = false;
    else {
      const s = (l.dealId && dealStatus.get(String(l.dealId))) || dealStatus.get(`lead:${l._id}`);
      if (s === 'won') won = true;
      else if (s === 'lost') won = false;
    }
    if (won === null) continue;
    // A closed lead's response time is what it was, however long ago it was created.
    out.push({ won, factors: factorsOf({ ...l, firstContactAt: contacts.get(String(l._id)) ?? null }, new Date(8.64e15)) });
  }
  return out;
}

export type ScoreModel = Pick<IModelDoc, 'closed' | 'won' | 'counts'> & { quality?: ModelQuality; trainedAt?: Date };

export async function modelOf(orgId: string): Promise<ScoreModel | null> {
  return (await CrmLeadScoreModel.findOne({ taskflowOrganizationId: toOrgOid(orgId) }).lean()) ?? null;
}

function rulesScore(l: LeadRow | Record<string, unknown>): number {
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  return computeLeadScore({
    contactEmail: s(l.contactEmail), companyName: s(l.companyName), website: s(l.website), estimatedBudget: Number(l.estimatedBudget) || undefined,
    companySize: s(l.companySize), serviceInterest: Array.isArray(l.serviceInterest) ? (l.serviceInterest as string[]) : [], timeline: s(l.timeline),
    decisionRole: s(l.decisionRole), rfpReceived: Boolean(l.rfpReceived), source: s(l.source), jobTitle: s(l.jobTitle),
  });
}

/** The score to store on a lead: learned when the workspace has enough history, else from filled-in fields. */
export async function scoreFor(orgId: string, lead: Record<string, unknown>, opts: { model?: ScoreModel | null; firstContactAt?: Date | null } = {}): Promise<number> {
  const model = opts.model === undefined ? await modelOf(orgId) : opts.model;
  if (!isUsable(model)) return rulesScore(lead);
  return scoreLead(model!, factorsOf({ ...(lead as LeadFacts), firstContactAt: opts.firstContactAt ?? null })).score;
}

/** Retrains one workspace and rescores its open leads. */
export async function retrainLeadScores(orgId: string): Promise<{ closed: number; won: number; usable: boolean; rescored: number; quality: ModelQuality }> {
  const orgOid = toOrgOid(orgId);
  const examples = await examplesFor(orgOid);
  const model = trainLeadModel(examples);
  const quality = qualityOf(model, examples);
  await CrmLeadScoreModel.updateOne(
    { taskflowOrganizationId: orgOid },
    { $set: { closed: model.closed, won: model.won, counts: model.counts, quality, trainedAt: new Date() } },
    { upsert: true }
  );
  let rescored = 0;
  if (isUsable(model)) {
    const open = (await CrmLead.find({ taskflowOrganizationId: orgOid, status: { $in: OPEN_LEAD_STATUSES } })
      .select(`${LEAD_FIELDS} score`)
      .limit(20_000)
      .lean()) as unknown as Array<LeadRow & { score?: number }>;
    const contacts = await firstContacts(orgOid, open.map((l) => l._id));
    const ops = open.flatMap((l) => {
      const score = scoreLead(model, factorsOf({ ...l, firstContactAt: contacts.get(String(l._id)) ?? null })).score;
      return score === l.score ? [] : [{ updateOne: { filter: { _id: l._id }, update: { $set: { score } }, timestamps: false } }];
    });
    for (let i = 0; i < ops.length; i += 500) await CrmLead.bulkWrite(ops.slice(i, i + 500) as never);
    rescored = ops.length;
  }
  return { closed: model.closed, won: model.won, usable: isUsable(model), rescored, quality };
}

/** Nightly: every workspace with closed leads. Returns how many were retrained. */
export async function retrainAllLeadScores(): Promise<number> {
  const orgs = await CrmLead.distinct('taskflowOrganizationId', { status: { $in: ['converted', 'unqualified'] } });
  let n = 0;
  for (const org of orgs) {
    try {
      await retrainLeadScores(String(org));
      n += 1;
    } catch (err) {
      console.error('[lead score] retrain failed', String(org), err);
    }
  }
  return n;
}

export interface LeadScoreExplained {
  score: number;
  source: 'learned' | 'rules';
  /** Overall win rate of closed leads, in percent. */
  baseRate: number | null;
  reasons: Reason[];
  closed: number;
  needed: number;
  trainedAt: Date | null;
}

/** A lead's score and why. The caller checks the person may open the lead. */
export async function explainLead(workspaceId: string | null | undefined, leadId: string): Promise<LeadScoreExplained> {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const lead = (await CrmLead.findOne({ _id: leadId, taskflowOrganizationId: orgOid })
    .select(`${LEAD_FIELDS} contactEmail companyName website serviceInterest jobTitle`)
    .lean()) as unknown as LeadRow | null;
  if (!lead) throw new ApiError(404, 'Lead not found');
  const model = await modelOf(orgId);
  if (!isUsable(model)) {
    return { score: rulesScore(lead), source: 'rules', baseRate: null, reasons: [], closed: model?.closed ?? 0, needed: MIN_CLOSED, trainedAt: model?.trainedAt ?? null };
  }
  const first = (await firstContacts(orgOid, [lead._id])).get(String(lead._id)) ?? null;
  const { score, base, contributions } = scoreLead(model!, factorsOf({ ...lead, firstContactAt: first }));
  const territoryIds = contributions.filter((c) => c.factor === 'territory').map((c) => c.value);
  const territories = new Map<string, string>();
  if (territoryIds.length) {
    const { CrmTerritory } = await import('../territories/territories.service');
    for (const t of await CrmTerritory.find({ _id: { $in: territoryIds }, taskflowOrganizationId: orgOid }).select('name').lean()) territories.set(String(t._id), String(t.name ?? ''));
  }
  return { score, source: 'learned', baseRate: base, reasons: reasonsOf(contributions, base, { territories }), closed: model!.closed, needed: MIN_CLOSED, trainedAt: model!.trainedAt ?? null };
}

/** How well the score has matched what happened, for CRM settings. */
export async function scoreStatus(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const model = await modelOf(orgId);
  return {
    source: isUsable(model) ? ('learned' as const) : ('rules' as const),
    closed: model?.closed ?? 0,
    won: model?.won ?? 0,
    needed: MIN_CLOSED,
    trainedAt: model?.trainedAt ?? null,
    quality: model?.quality ?? null,
  };
}
