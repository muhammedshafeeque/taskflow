import mongoose from 'mongoose';
import { SlaPolicy } from './models/slaPolicy.model';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';

/**
 * The targets a new SLA policy starts from (AUT-252), kept here only: the form asks the server for them. Urgent first
 * response is 30 minutes, the less strict promise; it applies to new policies only.
 */
export const DEFAULT_SLA_TARGETS = [
  { priority: 'urgent', firstResponseMinutes: 30, resolutionMinutes: 240 },
  { priority: 'high', firstResponseMinutes: 60, resolutionMinutes: 480 },
  { priority: 'medium', firstResponseMinutes: 240, resolutionMinutes: 1440 },
  { priority: 'low', firstResponseMinutes: 480, resolutionMinutes: 2880 },
];

export const slaDefaults = () => ({ targets: DEFAULT_SLA_TARGETS.map((t) => ({ ...t })) });

/** Checks targets sent from a form: known shape, whole positive minutes, resolution not before first response. */
function cleanTargets(input: unknown) {
  if (!Array.isArray(input)) throw new ApiError(400, 'Targets must be a list');
  const seen = new Set<string>();
  // A priority left at 0 and 0 has no target.
  const rows = input.filter((t) => Number((t as Record<string, unknown>)?.firstResponseMinutes) || Number((t as Record<string, unknown>)?.resolutionMinutes));
  return rows.map((t) => {
    const r = (t ?? {}) as Record<string, unknown>;
    const priority = String(r.priority ?? '').trim();
    const first = Number(r.firstResponseMinutes);
    const resolve = Number(r.resolutionMinutes);
    if (!priority) throw new ApiError(400, 'Each target needs a priority');
    if (seen.has(priority)) throw new ApiError(400, `Priority ${priority} is listed twice`);
    seen.add(priority);
    if (!Number.isInteger(first) || first < 1 || !Number.isInteger(resolve) || resolve < 1) throw new ApiError(400, `Targets for ${priority} must be whole minutes above 0`);
    if (resolve < first) throw new ApiError(400, `For ${priority}, resolution can't come before the first response`);
    return { priority, firstResponseMinutes: first, resolutionMinutes: resolve };
  });
}

export async function listSlaPolicies(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  return SlaPolicy.find({ taskflowOrganizationId: toOrgOid(orgId) }).sort({ name: 1 }).lean();
}

/**
 * A workspace with no enabled policy gets one so tickets have targets, marked as not reviewed: the setup check asks
 * an admin to confirm it (AUT-252).
 */
export async function ensureDefaultSla(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const existing = await SlaPolicy.findOne({ taskflowOrganizationId: toOrgOid(orgId), enabled: true });
  if (existing) return existing.toObject();
  const doc = await SlaPolicy.create({
    taskflowOrganizationId: toOrgOid(orgId),
    name: 'Default SLA',
    targets: slaDefaults().targets,
    enabled: true,
    needsReview: true,
  });
  return doc.toObject();
}

/** A policy made by a person: their targets, or the defaults they saw in the form. */
export async function createSlaPolicy(workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const doc = await SlaPolicy.create({
    taskflowOrganizationId: toOrgOid(orgId),
    name: String(input.name ?? 'SLA Policy').trim() || 'SLA Policy',
    targets: input.targets === undefined ? slaDefaults().targets : cleanTargets(input.targets),
    enabled: input.enabled !== false,
    needsReview: false,
    reviewedAt: new Date(),
    reviewedBy: userId && mongoose.isValidObjectId(userId) ? userId : null,
  });
  return doc.toObject();
}

/** Saving targets, or `reviewed: true`, counts as a person confirming them. */
export async function updateSlaPolicy(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const { pickUpdateFields } = await import('../../utils/pickUpdateFields');
  const $set = pickUpdateFields(input, [
    'name',
    'targets',
    'enabled',
    'priority',
    'businessHours',
    'calendarId',
  ]);
  if ('targets' in $set) $set.targets = cleanTargets($set.targets);
  if ('targets' in $set || input.reviewed === true) Object.assign($set, { needsReview: false, reviewedAt: new Date(), reviewedBy: userId && mongoose.isValidObjectId(userId) ? userId : null });
  const updated = await SlaPolicy.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: toOrgOid(orgId) },
    { $set },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(404, 'SLA policy not found');
  return updated;
}
