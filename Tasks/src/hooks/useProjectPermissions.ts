import { useState } from 'react';
import { useLoad } from '../lib/useLoad';
import { useAuth } from '../contexts/useAuth';
import { projectsApi } from '../lib/api';
import { PROJECT_PERMISSIONS } from '@shared/constants/permissions';
import { usePermissions } from './usePermissions';
import { hasProjectFullAccess, isReadPermission, userHasPermission } from '../utils/permissions';

export function useProjectPermissions(projectId: string | undefined) {
  const { token } = useAuth();
  const { permissions: globalPerms } = usePermissions();

  const [found, setFound] = useState<{ perms: string[]; archived: boolean }>({ perms: [], archived: false });
  // Your permissions in this project (none without a project: derived, AUT-69).
  const key = projectId && token ? `${token}:${projectId}` : null;
  const memberPerms = key ? found.perms : [];
  const archived = key ? found.archived : false;
  const { reload: load } = useLoad(key, async (active) => {
    const res = await projectsApi.getMyPermissions(projectId!, token!);
    if (!active()) return;
    setFound(res.success && res.data ? { perms: res.data.permissions ?? [], archived: Boolean(res.data.archived) } : { perms: [], archived: false });
  });

  const hasGlobalOverride = hasProjectFullAccess(globalPerms);
  const can = (...perms: string[]): boolean => {
    // An archived project is read-only (AUT-122): nothing that changes it is offered.
    if (archived && !perms.every(isReadPermission)) return false;
    if (hasGlobalOverride) return true;
    return perms.every((p) => userHasPermission(memberPerms, p));
  };
  /** May restore the archived project (project settings permission). */
  const canRestore = archived && (hasGlobalOverride || userHasPermission(memberPerms, PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE));
  return { can, hasGlobalOverride, memberPerms, archived, canRestore, reload: load };
}
