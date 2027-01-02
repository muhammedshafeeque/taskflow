import { ACCESS_STORAGE_KEY, api, TASKFLOW_ACTIVE_ORG_STORAGE_KEY, type AuthUser } from './api';
import { canAccessModule, MODULE_ACCESS, type ModuleId } from '../utils/moduleAccess';
import { canUseSelfService } from '../pages/me/myWorkspacePages';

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

/** Whether the person can open any work module; the Inbox and account settings don't count (AUT-407). */
export function hasWorkModule(user: Pick<AuthUser, 'role' | 'permissions'> | null | undefined): boolean {
  return (Object.keys(MODULE_ACCESS) as ModuleId[]).filter((id) => id !== 'inbox').some((id) => canAccessModule(user, id));
}

/**
 * Where to land after sign-in (AUT-407): people who only use self-service, and manage no one, open their
 * My Workspace Overview; everyone else opens Home. Home stays reachable for everyone.
 */
export async function landingPath(user: AuthUser, managesSomeone: () => Promise<boolean>): Promise<string> {
  if (!canUseSelfService(user) || hasWorkModule(user)) return '/';
  return (await managesSomeone().catch(() => true)) ? '/' : '/me/overview';
}

async function managesSomeone(): Promise<boolean> {
  let token = '';
  try {
    token = localStorage.getItem(ACCESS_STORAGE_KEY) ?? '';
  } catch {
    /* ignore */
  }
  const r = await api.get<{ people?: unknown[] }>('/me/hr/team', token || undefined);
  return Boolean(r.success && (r.data?.people?.length ?? 0) > 0);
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
    // The permissions in hand are the other workspace's, so Home, which lists My Workspace first.
    return '/';
  }
  return landingPath(user, managesSomeone);
}
