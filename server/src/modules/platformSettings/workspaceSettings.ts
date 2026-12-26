/**
 * AUT-191: which workspace a setting is for, and the per-workspace overrides behind the install-wide defaults.
 */
import mongoose from 'mongoose';
import { currentRequest } from '../../utils/requestContext';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { WorkspaceSettings, type IWorkspaceSettings } from './workspaceSettings.model';

type Overrides = {
  requireTwoFactor?: boolean;
  sessionIdleHours?: number;
  defaultRoleId?: string | null;
  enabledModules: Record<string, boolean>;
  currencies: Record<string, boolean>;
};

const validOid = (id: unknown): id is string => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

/** The workspace of the request in hand, when there is one. */
export function currentWorkspaceId(): string | undefined {
  const id = (currentRequest() as { activeOrganizationId?: string } | undefined)?.activeOrganizationId;
  return validOid(id) ? id : undefined;
}

const cache = new Map<string, { at: number; value: Overrides | null }>();
const CACHE_MS = 30_000;

export function forgetWorkspaceOverrides(orgId?: string) {
  if (orgId) cache.delete(orgId);
  else cache.clear();
}

const plainMap = (m: unknown): Record<string, boolean> =>
  !m ? {} : m instanceof Map ? Object.fromEntries(m.entries()) : { ...(m as Record<string, boolean>) };

/** What this workspace changed, or null when it follows the install defaults throughout. */
export async function workspaceOverrides(orgId: string | undefined): Promise<Overrides | null> {
  if (!validOid(orgId)) return null;
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const doc = (await WorkspaceSettings.findOne({ organizationId: orgId }).lean()) as (IWorkspaceSettings & Record<string, unknown>) | null;
  const value: Overrides | null = doc
    ? {
        ...(typeof doc.requireTwoFactor === 'boolean' ? { requireTwoFactor: doc.requireTwoFactor } : {}),
        ...(typeof doc.sessionIdleHours === 'number' ? { sessionIdleHours: doc.sessionIdleHours } : {}),
        ...('defaultRoleId' in doc && doc.defaultRoleId !== undefined ? { defaultRoleId: doc.defaultRoleId ? String(doc.defaultRoleId) : null } : {}),
        enabledModules: plainMap(doc.enabledModules),
        currencies: plainMap(doc.currencies),
      }
    : null;
  cache.set(orgId, { at: Date.now(), value });
  return value;
}

/** Save fields for one workspace; undefined values are left as they are. */
export async function saveWorkspaceOverrides(orgId: string, set: Record<string, unknown>, userId?: string) {
  const $set: Record<string, unknown> = { ...set };
  if (validOid(userId)) $set.updatedBy = new mongoose.Types.ObjectId(userId);
  await WorkspaceSettings.updateOne({ organizationId: orgId }, { $set, $setOnInsert: { organizationId: new mongoose.Types.ObjectId(orgId) } }, { upsert: true });
  forgetWorkspaceOverrides(orgId);
}

/** The workspaces a person is an active member of. */
export async function workspacesOf(userId: string): Promise<string[]> {
  if (!validOid(userId)) return [];
  return (await OrganizationMember.find({ user: userId, status: 'active' }).sort({ createdAt: 1 }).select('organization').lean()).map((m) => String(m.organization));
}
