import { ALL_TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { expandHeldPermissions, holdPermission, untraced, type HeldPermissions } from '../../shared/constants/legacyPermissionMap';

type Overrides = { granted?: string[]; revoked?: string[] } | null;

/**
 * Global permissions from roles, user type and per-user exceptions, each with where it comes from (AUT-98).
 * Admins get the full TaskFlow catalog, so new modules work without re-seeding roles. Colon-era codes are mapped
 * to dot notation. `revoked` lists what exceptions took away, with the sources it would otherwise have had; a
 * revoked permission can still be held when another one includes it.
 */
export function resolveHeldPermissions(input: {
  fromRoles: HeldPermissions;
  role: 'user' | 'admin';
  permissionOverrides?: Overrides;
}): { held: HeldPermissions; revoked: HeldPermissions } {
  const raw: HeldPermissions = new Map([...input.fromRoles].map(([code, sources]) => [code, [...sources]]));
  if (input.role === 'admin') {
    for (const p of ALL_TASK_FLOW_PERMISSIONS) holdPermission(raw, p, [{ kind: 'administrator', label: 'Administrator account: holds every permission' }]);
  }
  for (const p of input.permissionOverrides?.granted ?? []) {
    holdPermission(raw, p, [{ kind: 'exception', id: p, label: 'Exception granted to this person' }]);
  }
  const revoked: HeldPermissions = new Map();
  for (const p of input.permissionOverrides?.revoked ?? []) {
    revoked.set(p, raw.get(p) ?? []);
    raw.delete(p);
  }

  const held = expandHeldPermissions(raw);
  const creates = held.get('issue.issue.create');
  if (creates && !held.has('auth.user.list')) {
    holdPermission(held, 'auth.user.list', creates.map((s) => ({ ...s, because: ['issue.issue.create'] })));
  }
  return { held, revoked };
}

/** The same, as a plain list of codes. */
export function resolveEffectiveGlobalPermissions(input: {
  rolePermissions?: string[] | null;
  role: 'user' | 'admin';
  mustChangePassword?: boolean;
  permissionOverrides?: Overrides;
}): string[] {
  return [...resolveHeldPermissions({ ...input, fromRoles: untraced(input.rolePermissions ?? []) }).held.keys()];
}
