import mongoose from 'mongoose';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmLead } from '../models/crmLead.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContact } from '../models/crmContact.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { assertDealInReach, assertLeadInReach, dealScopeFilter, leadScopeFilter, type CrmReach } from '../crmScope';
import { checkPickValue } from '../../core/pickLists';
import '../crmPickLists';

const RELATED = ['account', 'contact', 'lead', 'deal', 'ticket'] as const;

/**
 * Who is asking (AUT-234). Activities on a lead or deal follow that record's access (AUT-29): with a limited
 * reach, people see and change only activities of leads and deals they reach, plus the ones assigned to them,
 * so a follow-up someone was asked to do never disappears from their list. Leave it out for work the server
 * does by itself.
 */
export type ActivityViewer = { reach: CrmReach; userId: string };

const limited = (viewer?: ActivityViewer): viewer is ActivityViewer & { reach: NonNullable<CrmReach> } => Boolean(viewer && viewer.reach !== null);

async function assertRecordInReach(orgId: string, viewer: ActivityViewer | undefined, relatedType: string, relatedId: string) {
  if (!limited(viewer)) return;
  if (relatedType === 'lead') await assertLeadInReach(orgId, viewer.reach, relatedId);
  if (relatedType === 'deal') await assertDealInReach(orgId, viewer.reach, relatedId);
}

/** 404 unless the activity is in the workspace and the viewer reaches its lead or deal (or, when allowed, is its assignee). */
async function findActivityInReach(id: string, orgId: string, viewer: ActivityViewer | undefined, opts: { assigneeMay: boolean }) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Activity not found');
  const existing = await CrmActivity.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!existing) throw new ApiError(404, 'Activity not found');
  if (!limited(viewer)) return existing;
  if (opts.assigneeMay && existing.assigneeId && String(existing.assigneeId) === viewer.userId) return existing;
  try {
    await assertRecordInReach(orgId, viewer, existing.relatedType, String(existing.relatedId));
  } catch {
    throw new ApiError(404, 'Activity not found');
  }
  return existing;
}

/** The related record must exist in this workspace. */
async function assertRecordExists(orgId: string, relatedType: string, relatedId: string) {
  const where = { _id: relatedId, taskflowOrganizationId: toOrgOid(orgId) };
  const found =
    relatedType === 'lead' ? await CrmLead.exists(where)
      : relatedType === 'deal' ? await CrmDeal.exists(where)
        : relatedType === 'account' ? await CrmAccount.exists(where)
          : relatedType === 'contact' ? await CrmContact.exists(where)
            : await ServiceTicket.exists(where);
  if (!found) throw new ApiError(404, 'Related record not found');
}

/**
 * Activities a viewer with a limited CRM scope may see: those on leads and deals in their reach, those on other
 * records, and their own (shared with the calendar feed, AUT-397). Null reach sees all.
 */
export async function activityReachFilter(orgOid: mongoose.Types.ObjectId, viewer: ActivityViewer): Promise<Record<string, unknown>> {
  if (!limited(viewer)) return {};
  const [leadIds, dealIds] = await Promise.all([
    CrmLead.distinct('_id', { taskflowOrganizationId: orgOid, ...leadScopeFilter(viewer.reach) }),
    CrmDeal.distinct('_id', { taskflowOrganizationId: orgOid, ...dealScopeFilter(viewer.reach) }),
  ]);
  const reachable = [
    { relatedType: { $nin: ['lead', 'deal'] } },
    { relatedType: 'lead', relatedId: { $in: leadIds } },
    { relatedType: 'deal', relatedId: { $in: dealIds } },
  ] as Array<Record<string, unknown>>;
  if (mongoose.isValidObjectId(viewer.userId)) reachable.push({ assigneeId: new mongoose.Types.ObjectId(viewer.userId) });
  return { $or: reachable };
}

export async function listActivities(
  workspaceId: string | null | undefined,
  opts: {
    relatedType?: string;
    relatedId?: string;
    type?: string;
    assigneeId?: string;
    mine?: boolean;
    overdue?: boolean;
    completed?: string;
    userId?: string;
  },
  viewer?: ActivityViewer
): Promise<Array<Record<string, unknown>>> {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (opts.relatedType) filter.relatedType = opts.relatedType;
  if (opts.relatedId && mongoose.isValidObjectId(opts.relatedId)) {
    filter.relatedId = new mongoose.Types.ObjectId(opts.relatedId);
  }
  if (opts.type) filter.type = opts.type;
  if (opts.assigneeId && mongoose.isValidObjectId(opts.assigneeId)) {
    filter.assigneeId = new mongoose.Types.ObjectId(opts.assigneeId);
  }
  if (opts.mine && opts.userId && mongoose.isValidObjectId(opts.userId)) {
    filter.assigneeId = new mongoose.Types.ObjectId(opts.userId);
  }
  if (opts.completed === '1' || opts.completed === 'true') {
    filter.completedAt = { $ne: null };
  } else if (opts.completed === '0' || opts.completed === 'false' || opts.overdue) {
    filter.$and = [...((filter.$and as object[]) ?? []), { $or: [{ completedAt: { $exists: false } }, { completedAt: null }] }];
  }
  if (opts.overdue) {
    filter.dueAt = { $lt: new Date() };
  }
  if (limited(viewer)) {
    if (opts.relatedType && opts.relatedId) await assertRecordInReach(orgId, viewer, opts.relatedType, opts.relatedId);
    filter.$and = [...((filter.$and as object[]) ?? []), await activityReachFilter(orgOid, viewer)];
  }
  const rows = await CrmActivity.find(filter)
    .populate('assigneeId', 'name email')
    .populate('createdBy', 'name email')
    .sort({ dueAt: 1, createdAt: -1 })
    .limit(200)
    .lean();

  const leadIds = rows.filter((r) => r.relatedType === 'lead').map((r) => r.relatedId);
  const dealIds = rows.filter((r) => r.relatedType === 'deal').map((r) => r.relatedId);
  const accountIds = rows.filter((r) => r.relatedType === 'account').map((r) => r.relatedId);
  const [leads, deals, accounts] = await Promise.all([
    leadIds.length ? CrmLead.find({ _id: { $in: leadIds } }).select('title').lean() : [],
    dealIds.length ? CrmDeal.find({ _id: { $in: dealIds } }).select('title').lean() : [],
    accountIds.length ? CrmAccount.find({ _id: { $in: accountIds } }).select('name').lean() : [],
  ]);
  const leadMap = new Map(leads.map((l) => [String(l._id), l.title]));
  const dealMap = new Map(deals.map((d) => [String(d._id), d.title]));
  const accountMap = new Map(accounts.map((a) => [String(a._id), a.name]));

  return rows.map((r) => ({
    ...r,
    relatedTitle:
      r.relatedType === 'lead'
        ? leadMap.get(String(r.relatedId))
        : r.relatedType === 'deal'
          ? dealMap.get(String(r.relatedId))
          : r.relatedType === 'account'
            ? accountMap.get(String(r.relatedId))
            : undefined,
  })) as Array<Record<string, unknown>>;
}

export async function createActivity(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId: string,
  viewer?: ActivityViewer
) {
  const orgId = requireWorkspaceId(workspaceId);
  const relatedType = String(input.relatedType ?? '');
  const relatedId = String(input.relatedId ?? '');
  if (!RELATED.includes(relatedType as (typeof RELATED)[number])) {
    throw new ApiError(400, 'Related record type is required');
  }
  if (!mongoose.isValidObjectId(relatedId)) throw new ApiError(400, 'Related record is required');
  const subject = String(input.subject ?? '').trim();
  if (!subject) throw new ApiError(400, 'Subject is required');
  await assertRecordInReach(orgId, viewer, relatedType, relatedId);
  await assertRecordExists(orgId, relatedType, relatedId);
  const doc = await CrmActivity.create({
    taskflowOrganizationId: toOrgOid(orgId),
    type: (await checkPickValue(orgId, 'crm.activity_type', input.type)) ?? 'note',
    subject,
    body: input.body,
    dueAt: input.dueAt ? new Date(String(input.dueAt)) : undefined,
    assigneeId: input.assigneeId && mongoose.isValidObjectId(String(input.assigneeId)) ? input.assigneeId : undefined,
    createdBy: userId,
    relatedType,
    relatedId,
    mailMessageId: input.mailMessageId,
  });
  if (relatedType === 'lead' && input.type === 'follow_up' && input.dueAt) {
    await CrmLead.updateOne(
      { _id: relatedId, taskflowOrganizationId: toOrgOid(orgId) },
      { $set: { nextFollowUpAt: new Date(String(input.dueAt)) } }
    );
  }
  return doc.toObject();
}

export async function updateActivity(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  viewer?: ActivityViewer
) {
  const orgId = requireWorkspaceId(workspaceId);
  await findActivityInReach(id, orgId, viewer, { assigneeMay: true });
  const patch: Record<string, unknown> = {};
  if (input.subject != null) patch.subject = String(input.subject).trim();
  if (input.type != null) {
    const current = (await CrmActivity.findById(id).select('type').lean())?.type;
    patch.type = (await checkPickValue(orgId, 'crm.activity_type', input.type, current)) ?? current;
  }
  if (input.completed === false) patch.completedAt = null;
  if ('body' in input) patch.body = input.body;
  if ('dueAt' in input) patch.dueAt = input.dueAt ? new Date(String(input.dueAt)) : undefined;
  if ('assigneeId' in input) {
    patch.assigneeId =
      input.assigneeId && mongoose.isValidObjectId(String(input.assigneeId)) ? input.assigneeId : undefined;
  }
  const updated = await CrmActivity.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: toOrgOid(orgId) },
    { $set: patch },
    { new: true, runValidators: true }
  ).lean();
  if (!updated) throw new ApiError(404, 'Activity not found');
  if (updated.relatedType === 'lead' && updated.type === 'follow_up' && 'dueAt' in input) {
    if (input.dueAt) {
      await CrmLead.updateOne(
        { _id: updated.relatedId, taskflowOrganizationId: toOrgOid(orgId) },
        { $set: { nextFollowUpAt: new Date(String(input.dueAt)) } }
      );
    }
  }
  return updated;
}

export async function completeActivity(id: string, workspaceId: string | null | undefined, viewer?: ActivityViewer) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await findActivityInReach(id, orgId, viewer, { assigneeMay: true });
  existing.completedAt = new Date();
  await existing.save();
  if (existing.relatedType === 'lead' && existing.type === 'follow_up') {
    const lead = await CrmLead.findOne({ _id: existing.relatedId, taskflowOrganizationId: orgOid });
    if (lead?.nextFollowUpAt && existing.dueAt) {
      const a = new Date(lead.nextFollowUpAt).toISOString().slice(0, 10);
      const b = new Date(existing.dueAt).toISOString().slice(0, 10);
      if (a === b) {
        lead.nextFollowUpAt = undefined;
        await lead.save();
      }
    }
  }
  return existing.toObject();
}

export async function deleteActivity(id: string, workspaceId: string | null | undefined, viewer?: ActivityViewer) {
  const orgId = requireWorkspaceId(workspaceId);
  await findActivityInReach(id, orgId, viewer, { assigneeMay: false });
  const deleted = await CrmActivity.findOneAndDelete({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!deleted) throw new ApiError(404, 'Activity not found');
  return { ok: true };
}
