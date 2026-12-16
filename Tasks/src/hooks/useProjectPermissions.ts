import { useState } from 'react';
import { useLoad } from '../lib/useLoad';
import { useAuth } from '../contexts/useAuth';
import { projectsApi } from '../lib/api';
import { TASK_FLOW_PERMISSIONS } from '@shared/constants/permissions';
import { usePermissions } from './usePermissions';
import { userHasPermission } from '../utils/permissions';

const PROJECT_FULL_ACCESS = [
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.READ,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.UPDATE,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.DELETE,
];

/** Same rule as the server's hasProjectFullAccess: creating projects alone is not full access (AUT-90). */
function hasProjectFullAccess(perms: string[]): boolean {
  if (perms.some((p) => p.endsWith('.*') && 'project.project.create'.startsWith(p.slice(0, -1)))) return true;
  return PROJECT_FULL_ACCESS.every((p) => perms.includes(p));
}

export function useProjectPermissions(projectId: string | undefined) {
  const { token } = useAuth();
  const { permissions: globalPerms } = usePermissions();

  const [found, setMemberPerms] = useState<string[]>([]);
  // Your permissions in this project (none without a project: derived, AUT-69).
  const key = projectId && token ? `${token}:${projectId}` : null;
  const memberPerms = key ? found : [];
  const { reload: load } = useLoad(key, async (active) => {
    const res = await projectsApi.getMyPermissions(projectId!, token!);
    if (active()) setMemberPerms(res.success && res.data?.permissions ? res.data.permissions : []);
  });

  const hasGlobalOverride = hasProjectFullAccess(globalPerms);
  const can = (...perms: string[]): boolean => {
    if (hasGlobalOverride) return true;
    return perms.every((p) => userHasPermission(memberPerms, p));
  };
  return { can, hasGlobalOverride, memberPerms, reload: load };
}
