import { TASK_FLOW_PERMISSIONS } from '@shared/constants/permissions';
export { userHasPermission, permissionToDot } from '@shared/constants/legacyPermissionMap';
export {
  canAny,
  isPlatformAdmin,
  canAccessModule,
  isModuleEnabled,
} from './moduleAccess';


const PROJECT_FULL_ACCESS = [
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.READ,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.UPDATE,
  TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.DELETE,
];

/** Same rule as the server's hasProjectFullAccess: creating projects alone is not full access (AUT-90). */
export function hasProjectFullAccess(perms: string[]): boolean {
  if (perms.some((p) => p.endsWith('.*') && 'project.project.create'.startsWith(p.slice(0, -1)))) return true;
  return PROJECT_FULL_ACCESS.every((p) => perms.includes(p));
}

/** Read-only permissions (read/list/view): the only ones that still work in an archived project (AUT-122). */
export function isReadPermission(permission: string): boolean {
  return /\.(read|list|view)$/.test(permission);
}
