import { DEFAULT_USER_PERMISSIONS } from '../../shared/constants/permissions';
import { expandHeldPermissions, holdPermission, untraced, type HeldPermissions } from '../../shared/constants/legacyPermissionMap';

/** Ensure inbox floor permissions are always present for TaskFlow users. */
export function addPermissionFloor(held: HeldPermissions): HeldPermissions {
  const out = expandHeldPermissions(held);
  for (const p of DEFAULT_USER_PERMISSIONS) holdPermission(out, p, [{ kind: 'everyone', label: 'Everyone with an account has this' }]);
  return out;
}

export function mergeTaskflowPermissionFloor(perms: string[]): string[] {
  return [...addPermissionFloor(untraced(perms)).keys()];
}
