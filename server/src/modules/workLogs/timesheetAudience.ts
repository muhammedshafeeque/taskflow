/**
 * AUT-375: whose time a person may see on the Timesheet page and in its Excel export.
 * - Without timesheet.timesheet.read (export: timesheet.timesheet.export): only their own, as before.
 * - With it: the people in their timesheet scope (taskflow.timesheet.scope.team / department), or the people who
 *   report to them when they have no scope; scope.all, a Super Admin (role admin) or full project access: everyone.
 * Projects are all of the workspace's when they see all projects, else the ones they belong to.
 */
import mongoose from 'mongoose';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { isPlatformAdmin } from '../../shared/constants/moduleAccess';
import { hasProjectFullAccess, seesAllProjects } from '../../middleware/requireProjectPermission';
import { reachOf, scopeLevel } from '../hrms/dataScope';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Project } from '../projects/project.model';
import { getProjectObjectIdsInWorkspace } from '../projects/workspaceProjectAccess';
import { ApiError } from '../../utils/ApiError';

const TS = PROJECT_PERMISSIONS.TIMESHEET.TIMESHEET;
type Viewer = { id: string; role?: string; permissions?: string[] };

/** 'self', 'team' (a set of people) or 'all'. `userIds` is null for everyone. */
export type Audience = { scope: 'self' | 'team' | 'all'; userIds: Set<string> | null; projectIds: mongoose.Types.ObjectId[] };

export async function timesheetAudience(viewer: Viewer, orgId: string | null | undefined, need: 'read' | 'export'): Promise<Audience> {
  const perms = viewer.permissions ?? [];
  const projects = async (wide: boolean) => {
    if (!orgId || !mongoose.isValidObjectId(orgId)) return [];
    if (wide && seesAllProjects(perms)) return (await Project.find({ taskflowOrganizationId: orgId }).distinct('_id')) as mongoose.Types.ObjectId[];
    return getProjectObjectIdsInWorkspace(viewer.id, orgId);
  };
  const superAdmin = isPlatformAdmin({ role: viewer.role, permissions: perms }) || hasProjectFullAccess(perms);
  const allowed = superAdmin || userHasPermission(perms, need === 'export' ? TS.EXPORT : TS.READ);
  if (!allowed || !orgId || !mongoose.isValidObjectId(orgId)) return { scope: 'self', userIds: new Set([viewer.id]), projectIds: await projects(false) };

  const orgOid = new mongoose.Types.ObjectId(orgId);
  const level = superAdmin ? 'all' : scopeLevel(perms, 'timesheet');
  if (level === 'all') return { scope: 'all', userIds: null, projectIds: await projects(true) };
  let userIds: Set<string>;
  if (level === 'own') {
    // No scope: the people who report to them directly.
    const me = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: viewer.id }).distinct('_id');
    const reports = me.length ? await HrmsEmployee.find({ taskflowOrganizationId: orgOid, managerId: { $in: me }, userId: { $ne: null } }).distinct('userId') : [];
    userIds = new Set([viewer.id, ...reports.map(String)]);
  } else {
    userIds = (await reachOf(orgOid, viewer.id, level))!.userIds;
  }
  return { scope: userIds.size > 1 ? 'team' : 'self', userIds, projectIds: await projects(true) };
}

/** Narrow the audience to one person or one team the viewer picked; a person outside it is refused. */
export async function narrowAudience(a: Audience, orgId: string | null | undefined, pick: { userId?: string; teamId?: string }): Promise<Set<string> | null> {
  let set = a.userIds;
  if (pick.teamId) {
    if (!mongoose.isValidObjectId(pick.teamId)) throw new ApiError(404, 'Team not found');
    const team = await ResourceTeam.findOne({ _id: pick.teamId, taskflowOrganizationId: orgId }).select('memberIds leadId').lean();
    if (!team) throw new ApiError(404, 'Team not found');
    const members = new Set([...(team.memberIds ?? []).map(String), ...(team.leadId ? [String(team.leadId)] : [])]);
    set = new Set([...members].filter((u) => !set || set.has(u)));
  }
  if (pick.userId) {
    if (set && !set.has(pick.userId)) throw new ApiError(404, 'Person not found');
    set = new Set([pick.userId]);
  }
  return set;
}

/** Mongo $match on the log author. */
export function authorMatch(userIds: Set<string> | null): Record<string, unknown> {
  if (userIds === null) return {};
  return { author: { $in: [...userIds].filter((u) => mongoose.isValidObjectId(u)).map((u) => new mongoose.Types.ObjectId(u)) } };
}
