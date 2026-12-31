import { Request, Response, NextFunction } from 'express';
import { resolveProjectRef } from '../modules/issues/issueKey';
import mongoose from 'mongoose';
import { ApiError } from '../utils/ApiError';
import { Project } from '../modules/projects/project.model';
import { archivedMessage, assertProjectWritable } from '../modules/projects/projectArchiveGuard';
import { ProjectMember, type IProjectMember } from '../modules/projects/projectMember.model';
import { Role } from '../modules/roles/role.model';
import { ALL_PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../shared/constants/permissions';
import {
  LEGACY_COLON_TO_DOT,
  LEGACY_CUSTOMER_COLON_TO_DOT,
  expandHeldPermissions,
  holdPermission,
  userHasPermission,
  type HeldPermissions,
  type PermissionSource,
} from '../shared/constants/legacyPermissionMap';

export type ProjectIdSource = { param?: string; query?: string; body?: string };

/**
 * Archived projects are read-only (AUT-122): a request that changes something (any method but GET/HEAD) and needs
 * more than a read/list/view permission is refused with 409. Routes that must work on an archived project (restore,
 * delete) pass `allowArchived`.
 */
export type ProjectPermissionOptions = { allowArchived?: boolean };

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether this request would change an archived project. */
export function changesProject(method: string, required: string[]): boolean {
  return !READ_METHODS.has(method.toUpperCase()) && !required.some((p) => /\.(read|list|view)$/.test(p));
}

const DEFAULT_PROJECT_ID_SOURCES = [
  { param: 'projectId' },
  { param: 'id' },
  { query: 'project' },
  { body: 'project' },
];

const PROJECT_FULL_ACCESS = [
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.READ,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.UPDATE,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.DELETE,
];

/** Returns true if the user's global permissions grant full override over all project-scoped checks.
 *  Triggers when:
 *   - user holds a wildcard like "project.*"
 *   - user holds all 4 explicit project CRUD perms
 *  Holding project.project.create alone only lets someone create projects: they see the ones they create,
 *  lead or are added to (decided in AUT-90; it used to count as full access). */
export function hasProjectFullAccess(userPerms: string[]): boolean {
  if (userPerms.some((p) => p.endsWith('.*') && 'project.project.create'.startsWith(p.slice(0, -1)))) return true;
  return PROJECT_FULL_ACCESS.every((p) => userPerms.includes(p));
}

const VIEW_PROJECT_PERMISSIONS: string[] = ALL_PROJECT_PERMISSIONS.filter((p) => /\.(read|list|view)$/.test(p));

/** "See all projects": reads any project of the workspace without being a member. Never edits. */
export function seesAllProjects(userPerms: string[]): boolean {
  return hasProjectFullAccess(userPerms) || userHasPermission(userPerms, TASK_FLOW_PERMISSIONS.TASKFLOW.PROJECT.LIST_ALL);
}

function normalizePermission(p: string): string {
  return LEGACY_COLON_TO_DOT[p] ?? LEGACY_CUSTOMER_COLON_TO_DOT[p] ?? p;
}

export function requireProjectPermission(
  permission: string,
  projectIdSource?: ProjectIdSource,
  options: ProjectPermissionOptions = {}
) {
  const sources = projectIdSource ? [projectIdSource] : DEFAULT_PROJECT_ID_SOURCES;
  const required = normalizePermission(permission);

  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      next(new ApiError(401, 'Authentication required'));
      return;
    }

    const authUser = req.user as any;
    const userPerms = authUser.permissions ?? [];

    let projectId: string | undefined;
    let from: ProjectIdSource | undefined;
    for (const src of sources) {
      if (src.param && req.params[src.param]) {
        projectId = req.params[src.param];
        from = src;
        break;
      }
      if (src.query && req.query[src.query]) {
        projectId = String(req.query[src.query]);
        from = src;
        break;
      }
      if (src.body && req.body && typeof req.body === 'object' && (req.body as Record<string, unknown>)[src.body]) {
        projectId = String((req.body as Record<string, unknown>)[src.body]);
        from = src;
        break;
      }
    }

    if (!projectId) {
      next(new ApiError(400, 'Project context required'));
      return;
    }

    // A project key (e.g. "PC") is accepted too, looked up in the active workspace only (AUT-66). The
    // resolved id is written back so the handler works with the id, never a key cast to an ObjectId.
    if (!/^[a-f0-9]{24}$/i.test(projectId)) {
      const activeWs = (req as Request & { activeOrganizationId?: string }).activeOrganizationId;
      const resolved = await resolveProjectRef(projectId, activeWs);
      if (!resolved) {
        next(new ApiError(404, 'Project not found'));
        return;
      }
      projectId = resolved;
      if (from?.param) req.params[from.param] = resolved;
      else if (from?.query) (req.query as Record<string, unknown>)[from.query] = resolved;
      else if (from?.body) (req.body as Record<string, unknown>)[from.body] = resolved;
    }

    const proj = await Project.findById(projectId).select('taskflowOrganizationId archived key name').lean();
    if (!proj) {
      next(new ApiError(404, 'Project not found'));
      return;
    }
    const projectTfOrg = (proj as { taskflowOrganizationId?: unknown }).taskflowOrganizationId;
    const projectOrgStr = projectTfOrg ? String(projectTfOrg) : '';
    const activeOrg = (req as Request & { activeOrganizationId?: string }).activeOrganizationId;
    if (!projectOrgStr) {
      next(new ApiError(403, 'Project is not linked to a workspace'));
      return;
    }
    if (!activeOrg || projectOrgStr !== activeOrg) {
      // Another workspace's project reads as missing, so nobody learns it exists (AUT-338).
      next(new ApiError(404, 'Project not found'));
      return;
    }

    const access = await projectAccessFor(projectId, authUser.id, userPerms);
    const held = [...access.held.keys()];
    if (!access.full && !userHasPermission(held, required)) {
      next(new ApiError(403, access.member ? 'Insufficient permissions for this project' : 'You are not a member of this project'));
      return;
    }
    if (proj.archived && !options.allowArchived && changesProject(req.method, [required])) {
      next(new ApiError(409, archivedMessage(proj)));
      return;
    }
    if (!access.full) (req as Request & { projectPermissions?: string[] }).projectPermissions = held;
    next();
  };
}

export type ProjectAccess = {
  /** Full access passes every check on every project of the workspace. */
  full: boolean;
  member: Pick<IProjectMember, 'role' | 'designationId' | 'permissions' | 'createdAt'> | null;
  /** What they may do in this project, with where each permission comes from (AUT-98). */
  held: HeldPermissions;
};

/**
 * What someone may do in one project: full access or "see all projects" from their workspace permissions, and what
 * their membership gives. The caller checks that the project is in the workspace. Full access makes membership
 * irrelevant, so it is only looked up then with `always` (to explain it).
 */
export async function projectAccessFor(projectId: string, userId: string, userPerms: string[], always = false): Promise<ProjectAccess> {
  const full = hasProjectFullAccess(userPerms);
  const raw: HeldPermissions = new Map();
  if (full) for (const p of ALL_PROJECT_PERMISSIONS) holdPermission(raw, p, [{ kind: 'project_full_access', label: 'Full access to every project' }]);
  if (full && !always) return { full, member: null, held: raw };

  const member = await ProjectMember.findOne({ project: projectId, user: userId }).lean();
  if (member) {
    const own = Array.isArray(member.permissions) ? member.permissions : [];
    const legacyRole = own.length === 0 && member.role ? await Role.findById(member.role).select('name permissions').lean() : null;
    const source: PermissionSource = legacyRole
      ? { kind: 'project_role', id: String(member.role), label: `Project member with the role "${legacyRole.name}"` }
      : { kind: 'designation', id: member.designationId ? String(member.designationId) : undefined, label: 'Project membership' };
    for (const p of legacyRole?.permissions ?? own) holdPermission(raw, p, [source]);
  }
  const held = expandHeldPermissions(raw);
  if (!full && seesAllProjects(userPerms)) for (const p of VIEW_PROJECT_PERMISSIONS) holdPermission(held, p, [{ kind: 'see_all_projects', label: 'Sees all projects' }]);
  return { full, member, held };
}

export async function getProjectPermissionsForUser(
  projectId: string,
  userId: string,
  userPermissions?: string[],
  activeOrganizationId?: string
): Promise<string[]> {
  const proj = await Project.findById(projectId).select('taskflowOrganizationId').lean();
  if (!proj) return [];
  const pOrg = (proj as { taskflowOrganizationId?: unknown }).taskflowOrganizationId;
  const projectOrgStr = pOrg ? String(pOrg) : '';
  if (!projectOrgStr || (activeOrganizationId && projectOrgStr !== activeOrganizationId)) {
    return [];
  }
  return [...(await projectAccessFor(projectId, userId, userPermissions ?? [])).held.keys()];
}

/**
 * Project-scoped permission check for records that belong to a project (sprints, boards…): `resolveProjectId`
 * finds the record's project (null when the record doesn't exist → 404). Pass several permissions to accept any.
 */
export function requireProjectPermissionVia(
  permission: string | string[],
  resolveProjectId: (req: Request) => Promise<string | null | undefined>,
  notFoundMessage = 'Not found'
) {
  const required = (Array.isArray(permission) ? permission : [permission]).map(normalizePermission);
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        next(new ApiError(401, 'Authentication required'));
        return;
      }
      const projectId = await resolveProjectId(req);
      if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
        next(new ApiError(404, notFoundMessage));
        return;
      }
      const authUser = req.user as { id: string; permissions?: string[] };
      const perms = await getProjectPermissionsForUser(projectId, authUser.id, authUser.permissions, req.activeOrganizationId);
      if (!perms.length) {
        next(new ApiError(403, 'You are not a member of this project'));
        return;
      }
      if (!required.some((p) => userHasPermission(perms, p))) {
        next(new ApiError(403, 'Insufficient permissions for this project'));
        return;
      }
      // Archived projects are read-only (AUT-122).
      if (changesProject(req.method, required)) await assertProjectWritable(projectId);
      (req as Request & { projectPermissions?: string[]; resolvedProjectId?: string }).projectPermissions = perms;
      (req as Request & { resolvedProjectId?: string }).resolvedProjectId = projectId;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Reads the project of a record by id (from a route param), for requireProjectPermissionVia. */
export function projectOfRecord(model: { findById: (id: string) => { select: (f: string) => { lean: () => Promise<unknown> } } }, param = 'id') {
  return async (req: Request): Promise<string | null> => {
    const id = req.params[param];
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = (await model.findById(id).select('project').lean()) as { project?: unknown } | null;
    return doc?.project ? String(doc.project) : null;
  };
}
