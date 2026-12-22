import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { Project } from './project.model';

export * from './projectArchiveGuard';

/** Archives or restores a project. Needs project settings permission (checked by the route). Audited. */
export async function setProjectArchived(
  projectId: string,
  workspaceId: string,
  archived: boolean,
  actorId: string,
  ip?: string
): Promise<{ id: string; archived: boolean; archivedAt: Date | null; archivedBy: string | null }> {
  const current = await Project.findOne({ _id: projectId, taskflowOrganizationId: workspaceId })
    .select('name key archived archivedAt archivedBy')
    .lean<{ name: string; key: string; archived?: boolean; archivedAt?: Date | null; archivedBy?: unknown }>();
  if (!current) throw new ApiError(404, 'Project not found');
  if (Boolean(current.archived) !== archived) {
    await Project.updateOne(
      { _id: projectId },
      archived
        ? { $set: { archived: true, archivedAt: new Date(), archivedBy: actorId } }
        : { $set: { archived: false, archivedAt: null, archivedBy: null } }
    );
    logAudit({
      userId: actorId,
      action: archived ? 'project.archived' : 'project.restored',
      resourceType: 'project',
      resourceId: projectId,
      projectId,
      meta: { name: current.name, key: current.key },
      ip,
    });
  }
  const after = await Project.findById(projectId).select('archived archivedAt archivedBy').lean<{ archived?: boolean; archivedAt?: Date | null; archivedBy?: unknown }>();
  return {
    id: projectId,
    archived: Boolean(after?.archived),
    archivedAt: after?.archivedAt ?? null,
    archivedBy: after?.archivedBy ? String(after.archivedBy) : null,
  };
}
