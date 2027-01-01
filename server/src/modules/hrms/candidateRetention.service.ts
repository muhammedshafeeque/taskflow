/**
 * AUT-372: delete a candidate, and purge rejected or withdrawn applications after the time set in HR settings.
 * Deleting removes the candidate with their CV file, CV text and AI match, their offers, the recruiting copilot's
 * record of them and the prompts and replies the copilot sent about them; each deletion is in the audit log without
 * the person's details.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { HrmsCandidate } from './models/hrmsPeople.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsRecruitingAiUse } from './recruitingCopilot/recruiting.service';
import { AiActivity } from '../ai/layer/ai.models';
import { ApprovalRequest } from '../approvals/approval.models';
import { discardStoredCv } from './candidateCv.service';
import { assertCandidateJobInReach } from './people.service';
import type { Reach } from './dataScope';

const DAY = 86_400_000;
/** Statuses an application can be purged in: closed without a hire. */
export const PURGEABLE_STATUSES = ['rejected', 'withdrawn'] as const;

type CandidateRow = { _id: mongoose.Types.ObjectId; taskflowOrganizationId: mongoose.Types.ObjectId; jobId: unknown; status: string; cvFile?: { key?: string } | null };

/** Everything kept about one candidate. The hired are refused: their employee record holds what HR needs. */
async function removeCandidate(c: CandidateRow, audit: { userId?: string; reason: 'deleted' | 'retention' }) {
  if (c.status === 'hired') throw new ApiError(400, 'This candidate was hired. Their details are kept with the employee record');
  const offers = await HrmsOffer.find({ candidateId: c._id }).select('_id').lean();
  const offerIds = offers.map((o) => o._id);
  if (offerIds.length) {
    // An offer waiting for approval has nothing left to approve; its title named the candidate.
    await ApprovalRequest.updateMany({ recordType: 'offer', recordId: { $in: offerIds }, status: 'pending' }, { $set: { status: 'cancelled', completedAt: new Date() } });
    await ApprovalRequest.updateMany({ recordType: 'offer', recordId: { $in: offerIds } }, { $set: { title: 'Offer: deleted candidate' } });
    await HrmsOffer.deleteMany({ _id: { $in: offerIds } });
  }
  const uses = await HrmsRecruitingAiUse.find({ candidateId: c._id }).select('aiActivityId').lean();
  const activityIds = uses.map((u) => u.aiActivityId).filter((x): x is string => Boolean(x) && mongoose.isValidObjectId(x));
  // The usage record stays for cost and counts; what was sent about the person goes.
  if (activityIds.length) await AiActivity.updateMany({ _id: { $in: activityIds } }, { $unset: { prompt: 1, reply: 1 } });
  await HrmsRecruitingAiUse.deleteMany({ candidateId: c._id });
  await HrmsCandidate.deleteOne({ _id: c._id });
  await discardStoredCv(c.cvFile?.key ?? undefined);
  logAudit({
    ...(audit.userId ? { userId: audit.userId } : { actorType: 'system', actorLabel: 'Candidate retention' }),
    action: audit.reason === 'deleted' ? 'hrms.candidate.deleted' : 'hrms.candidate.purged',
    resourceType: 'hrms_candidate',
    resourceId: String(c._id),
    workspaceId: String(c.taskflowOrganizationId),
    meta: { jobId: String(c.jobId), status: c.status, offers: offerIds.length, hadCvFile: Boolean(c.cvFile?.key) },
  });
}

/** A recruiter deletes a candidate they can see, for example on the person's request. */
export async function deleteCandidate(ws: string | null | undefined, id: string, userId: string, reach: Reach) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Candidate not found');
  const c = (await HrmsCandidate.findOne({ _id: id, taskflowOrganizationId: toOrgOid(requireWorkspaceId(ws)) }).select('taskflowOrganizationId jobId status +cvFile').lean()) as CandidateRow | null;
  if (!c) throw new ApiError(404, 'Candidate not found');
  await assertCandidateJobInReach(reach, c.jobId);
  await removeCandidate(c, { userId, reason: 'deleted' });
  return { deleted: true };
}

/** How long rejected or withdrawn applications are kept, in days; null keeps them. */
export function cleanRetentionDays(v: unknown): number | null {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 30 || n > 3650) throw new ApiError(400, 'Keep closed applications for 30 to 3650 days, or leave it empty to keep them');
  return n;
}

/** Purges closed applications older than each workspace's retention time. Returns how many were removed. */
export async function purgeOldApplications(now = new Date()): Promise<number> {
  const settings = await HrmsSettings.find({ candidateRetentionDays: { $gte: 1 } }).select('taskflowOrganizationId candidateRetentionDays').lean();
  let removed = 0;
  for (const s of settings) {
    const days = Number((s as { candidateRetentionDays?: number }).candidateRetentionDays);
    const before = new Date(now.getTime() - days * DAY);
    const rows = (await HrmsCandidate.find({
      taskflowOrganizationId: s.taskflowOrganizationId,
      status: { $in: PURGEABLE_STATUSES },
      $or: [{ closedAt: { $lt: before } }, { closedAt: null, updatedAt: { $lt: before } }],
    })
      .select('taskflowOrganizationId jobId status +cvFile')
      .limit(500)
      .lean()) as CandidateRow[];
    for (const c of rows) {
      await removeCandidate(c, { reason: 'retention' });
      removed += 1;
    }
  }
  return removed;
}
