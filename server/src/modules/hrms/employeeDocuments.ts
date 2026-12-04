/** Pure rules for employee documents (AUT-63): expiry state and who may see what. */
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';

const D = TASK_FLOW_PERMISSIONS.TASKFLOW.HR.DOCUMENT;
const DAY = 86_400_000;

export type ExpiryState = 'none' | 'valid' | 'expiring' | 'expired';

/** A document is good through its expiry day; "expiring" from `remindDays` before it. */
export function expiryState(expiresOn: Date | null | undefined, today: Date, remindDays: number): ExpiryState {
  if (!expiresOn) return 'none';
  const left = Math.round((new Date(expiresOn).getTime() - today.getTime()) / DAY);
  if (left < 0) return 'expired';
  return left <= remindDays ? 'expiring' : 'valid';
}

export function daysToExpiry(expiresOn: Date, today: Date): number {
  return Math.round((new Date(expiresOn).getTime() - today.getTime()) / DAY);
}

export type DocumentRights = { read: boolean; manage: boolean; sensitive: boolean };

export function documentRights(permissions: string[]): DocumentRights {
  const has = (p: string) => userHasPermission(permissions, p);
  const manage = has(D.MANAGE);
  return { read: manage || has(D.READ), manage, sensitive: has(D.SENSITIVE) };
}

export const isSensitive = (type: string, sensitiveTypes: string[] | undefined) => (sensitiveTypes ?? []).some((t) => t.toLowerCase() === type.toLowerCase());
