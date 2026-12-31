import { TASKFLOW_ACTIVE_ORG_STORAGE_KEY, type AuthUser } from './api';

/**
 * After sign-in, which workspace to open (AUT-342): the one last used on this device, else the one the server
 * remembers for this person (last used on any device), else their oldest. Only workspaces they still belong to,
 * and never an archived one. With none at all, the no-workspace page.
 */
export function pickWorkspace(user: AuthUser, stored: string | null): string | undefined {
  const open = (user.organizations ?? []).filter((o) => o.status !== 'archived');
  const has = (id?: string | null) => Boolean(id) && open.some((o) => o.id === id);
  if (has(stored)) return stored!;
  if (has(user.activeOrganizationId)) return user.activeOrganizationId;
  return open[0]?.id;
}

export async function resolvePostAuthRoute(
  user: AuthUser,
  switchWorkspace: (organizationId: string) => Promise<{ ok: boolean; error?: string }>
): Promise<string> {
  if (user.userType === 'customer') return '/portal';
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  const orgId = pickWorkspace(user, stored);
  if (!orgId) return '/no-workspace';
  if (user.activeOrganizationId !== orgId) {
    await switchWorkspace(orgId);
    try {
      localStorage.setItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY, orgId);
    } catch {
      /* ignore */
    }
  }
  return '/';
}
