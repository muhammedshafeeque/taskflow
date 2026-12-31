import mongoose from 'mongoose';
import { currentRequest } from '../../utils/requestContext';
import { AuditLog, type AuditActorType } from './auditLog.model';
import { Project } from '../projects/project.model';
import { OrganizationMember } from '../organizations/organizationMember.model';

export interface CreateAuditLogInput {
  /** Omit only for system events with no user / service account. */
  userId?: string;
  actorType?: AuditActorType;
  actorLabel?: string;
  onBehalfOf?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  projectId?: string;
  meta?: Record<string, unknown>;
  ip?: string;
  /** The workspace it belongs to (AUT-350). Left out: meta.workspaceId, else the request's active workspace. */
  workspaceId?: string | null;
  /** A server-level entry, in no workspace (platform settings, a deleted workspace). */
  platform?: boolean;
}

/** Which workspace an entry belongs to. */
function workspaceFor(input: CreateAuditLogInput): mongoose.Types.ObjectId | null {
  if (input.platform) return null;
  const raw = input.workspaceId ?? (input.meta?.workspaceId as string | undefined) ?? currentRequest()?.activeOrganizationId;
  return raw && mongoose.Types.ObjectId.isValid(String(raw)) ? new mongoose.Types.ObjectId(String(raw)) : null;
}

export async function create(input: CreateAuditLogInput): Promise<void> {
  await AuditLog.create({
    user: input.userId,
    actorType: input.actorType ?? 'user',
    actorLabel: input.actorLabel,
    onBehalfOf: input.onBehalfOf,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    projectId: input.projectId,
    meta: input.meta,
    ip: input.ip,
    taskflowOrganizationId: workspaceFor(input),
  });
}

export interface ListAuditLogsFilters {
  user?: string;
  action?: string;
  resourceType?: string;
  projectId?: string;
  /** Who is reading: entries about a control alert are left out for the people it is about (AUT-110). */
  viewerId?: string;
  /** Server-level entries instead of the workspace's; platform admins only (AUT-350). */
  platform?: boolean;
}

export interface ListAuditLogsOptions {
  page?: number;
  limit?: number;
}

export async function findAll(
  filters: ListAuditLogsFilters = {},
  opts: ListAuditLogsOptions = {},
  taskflowOrganizationId?: string | null
): Promise<{ data: unknown[]; total: number; page: number; limit: number; totalPages: number }> {
  const { page = 1, limit = 50 } = opts;
  const skip = (page - 1) * limit;

  const filter: Record<string, unknown> = {};
  if (filters.viewerId) filter['meta.hiddenFrom'] = { $ne: filters.viewerId };
  if (filters.user) filter.user = filters.user;
  if (filters.action) filter.action = filters.action;
  if (filters.resourceType) filter.resourceType = filters.resourceType;
  if (filters.projectId) filter.projectId = filters.projectId;

  let mongoFilter: Record<string, unknown> = filter;

  if (filters.platform) {
    // Server-level entries: in no workspace, and not an older entry about a workspace's project.
    const platform = { taskflowOrganizationId: null, $or: [{ projectId: null }, { projectId: { $exists: false } }], 'meta.workspaceId': { $exists: false } };
    mongoFilter = Object.keys(filter).length > 0 ? { $and: [filter, platform] } : platform;
  } else if (taskflowOrganizationId && mongoose.Types.ObjectId.isValid(taskflowOrganizationId)) {
    const orgOid = new mongoose.Types.ObjectId(taskflowOrganizationId);
    const [workspaceProjectIds, orgMemberUserIds] = await Promise.all([
      Project.find({ taskflowOrganizationId: orgOid }).distinct('_id'),
      OrganizationMember.find({ organization: orgOid, status: 'active' }).distinct('user'),
    ]);
    // Entries carry their workspace now (AUT-350); older ones are matched as before.
    const workspaceScope = {
      $or: [
        { taskflowOrganizationId: orgOid },
        {
          $and: [
            // Only entries from before entries carried a workspace; a new server-level entry stores null.
            { taskflowOrganizationId: { $exists: false } },
            {
              $or: [
                { projectId: { $in: workspaceProjectIds } },
                { 'meta.workspaceId': String(orgOid) },
                {
                  $and: [
                    { $or: [{ projectId: null }, { projectId: { $exists: false } }] },
                    { 'meta.workspaceId': { $exists: false } },
                    { user: { $in: orgMemberUserIds } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    mongoFilter = Object.keys(filter).length > 0 ? { $and: [filter, workspaceScope] } : workspaceScope;
  }

  const [data, total] = await Promise.all([
    AuditLog.find(mongoFilter)
      .populate('user', 'name email')
      .populate('onBehalfOf', 'name email')
      .populate('projectId', 'name key')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    AuditLog.countDocuments(mongoFilter),
  ]);

  return {
    data,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };
}
