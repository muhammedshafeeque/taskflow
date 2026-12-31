/**
 * Archived workspaces (AUT-340). An archived workspace can't be entered, switched to, or used by API tokens, the
 * MCP connection or automations. Its admins can still open it read-only, to export or restore it.
 */
import mongoose from 'mongoose';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { ApiError } from '../../utils/ApiError';

const TTL_MS = 30_000;
const cache = new Map<string, { archived: boolean; at: number }>();

export const ARCHIVED_MESSAGE = 'This workspace is archived';

export async function isWorkspaceArchived(orgId: string | null | undefined): Promise<boolean> {
  if (!orgId || !mongoose.isValidObjectId(orgId)) return false;
  const hit = cache.get(String(orgId));
  if (hit && Date.now() - hit.at < TTL_MS) return hit.archived;
  const org = await Organization.findById(orgId).select('status').lean();
  const archived = org?.status === 'archived';
  cache.set(String(orgId), { archived, at: Date.now() });
  return archived;
}

/** Call after the status changes, so the next request sees it at once. */
export function forgetWorkspaceStatus(orgId?: string): void {
  if (orgId) cache.delete(String(orgId));
  else cache.clear();
}

export async function isWorkspaceAdmin(userId: string, orgId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(userId) || !mongoose.isValidObjectId(orgId)) return false;
  return Boolean(await OrganizationMember.exists({ organization: orgId, user: userId, status: 'active', role: 'org_admin' }));
}

/** 403 when the workspace is archived, for anything that acts in it on its own (automations, tokens). */
export async function assertWorkspaceOpen(orgId: string | null | undefined): Promise<void> {
  if (await isWorkspaceArchived(orgId)) throw new ApiError(403, ARCHIVED_MESSAGE);
}

/** Paths an admin may still write to in an archived workspace: their own sign-in, and the workspace itself (to restore). */
export function writableWhileArchived(method: string, url: string): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return true;
  const path = url.split('?')[0];
  return path.startsWith('/api/auth/') || /^\/api\/organizations(\/|$)/.test(path);
}
