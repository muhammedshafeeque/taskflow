import { Request, Response, NextFunction } from 'express';
import { Issue } from '../modules/issues/issue.model';
import { Project } from '../modules/projects/project.model';
import { ApiError } from '../utils/ApiError';
import { requireProjectPermission, getProjectPermissionsForUser, hasProjectFullAccess, changesProject } from './requireProjectPermission';
import { assertProjectWritable } from '../modules/projects/projectArchiveGuard';
import {
  LEGACY_COLON_TO_DOT,
  LEGACY_CUSTOMER_COLON_TO_DOT,
  userHasPermission,
} from '../shared/constants/legacyPermissionMap';

function normalizePermission(p: string): string {
  return LEGACY_COLON_TO_DOT[p] ?? LEGACY_CUSTOMER_COLON_TO_DOT[p] ?? p;
}

/**
 * Middleware: resolve issueId from params → project → check project-scoped permission.
 * Pass several permissions to accept any one of them.
 */
export function requireIssuePermission(permission: string | string[], issueIdParam = 'id') {
  const required = (Array.isArray(permission) ? permission : [permission]).map(normalizePermission);

  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      next(new ApiError(401, 'Authentication required'));
      return;
    }
    const issueId = req.params[issueIdParam] ?? req.params.issueId;
    if (!issueId) {
      next(new ApiError(400, 'Issue id required'));
      return;
    }
    const issue = await Issue.findById(issueId).select('project').lean();
    if (!issue?.project) {
      next(new ApiError(404, 'Issue not found'));
      return;
    }
    const projectId = String(issue.project);
    // Full access to projects is full access in this workspace only: another workspace's issue reads as missing (AUT-338).
    const inWorkspace = req.activeOrganizationId
      ? await Project.exists({ _id: issue.project, taskflowOrganizationId: req.activeOrganizationId })
      : null;
    if (!inWorkspace) {
      next(new ApiError(404, 'Issue not found'));
      return;
    }
    req.params.projectId = projectId;
    (req as Request & { issueProjectId?: string }).issueProjectId = projectId;

    // Archived projects are read-only (AUT-122); checked once the caller is known to have access.
    const pass = async () => {
      if (changesProject(req.method, required)) {
        try {
          await assertProjectWritable(projectId);
        } catch (err) {
          next(err);
          return;
        }
      }
      next();
    };

    const authUser = req.user as { id: string; permissions?: string[] };
    if (authUser.permissions && hasProjectFullAccess(authUser.permissions)) {
      (req as Request & { projectPermissions?: string[] }).projectPermissions =
        await getProjectPermissionsForUser(projectId, authUser.id, authUser.permissions, req.activeOrganizationId);
      await pass();
      return;
    }

    const perms = await getProjectPermissionsForUser(
      projectId,
      authUser.id,
      authUser.permissions,
      req.activeOrganizationId
    );
    if (!required.some((p) => userHasPermission(perms, p))) {
      next(new ApiError(403, 'Insufficient permissions for this project'));
      return;
    }
    (req as Request & { projectPermissions?: string[] }).projectPermissions = perms;
    await pass();
  };
}

/** For create issue — body.project is required. */
export function requireProjectPermissionFromBody(permission: string, bodyField = 'project') {
  return requireProjectPermission(permission, { body: bodyField });
}
