import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { Project } from '../../projects/project.model';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmAccount } from '../models/crmAccount.model';

/**
 * New work for a customer can be paused, for example while an invoice is long overdue (AUT-105). Work under way goes
 * on; new projects for the customer and new sprints in its projects are refused until someone allows them again.
 */
export async function setWorkPaused(id: string, ws: string | null | undefined, paused: boolean, reason: unknown, actorId: string) {
  const why = String(reason ?? '').trim().slice(0, 300);
  if (paused && !why) throw new ApiError(400, 'Say why new work is paused');
  const org = toOrgOid(requireWorkspaceId(ws));
  const account = mongoose.isValidObjectId(id) ? await CrmAccount.findOne({ _id: id, taskflowOrganizationId: org }).select('workPaused').lean() : null;
  if (!account) throw new ApiError(404, 'Account not found');
  if (Boolean(account.workPaused?.at) !== paused) {
    await CrmAccount.updateOne({ _id: id }, paused ? { $set: { workPaused: { at: new Date(), reason: why, by: actorId } } } : { $unset: { workPaused: 1 } });
    logAudit({ userId: actorId, action: paused ? 'crm.account.work_paused' : 'crm.account.work_resumed', resourceType: 'crm_account', resourceId: id, meta: { reason: why || undefined } });
  }
  return { workPaused: (await CrmAccount.findById(id).select('workPaused').lean())?.workPaused ?? null };
}

/** Refuses new work for a paused customer, named by its account, its portal organisation or one of its projects. */
export async function assertNewWorkAllowed(orgId: string, about: { accountId?: unknown; customerOrgId?: unknown; projectId?: unknown }): Promise<void> {
  const isId = (v: unknown) => Boolean(v) && mongoose.isValidObjectId(String(v));
  const or: Record<string, unknown>[] = [];
  if (isId(about.accountId)) or.push({ _id: about.accountId });
  if (isId(about.customerOrgId)) or.push({ customerOrgId: about.customerOrgId });
  if (isId(about.projectId)) {
    or.push({ projectIds: about.projectId });
    const p = await Project.findById(String(about.projectId)).select('crmAccountId orgId').lean();
    if (p?.crmAccountId) or.push({ _id: p.crmAccountId });
    if (p?.orgId) or.push({ customerOrgId: p.orgId });
  }
  if (!or.length) return;
  const paused = await CrmAccount.findOne({ taskflowOrganizationId: toOrgOid(orgId), 'workPaused.at': { $ne: null }, $or: or }).select('name workPaused').lean();
  if (paused) throw new ApiError(409, `New work for ${paused.name} is paused: ${paused.workPaused?.reason}. It can be allowed again on the customer's page.`);
}
