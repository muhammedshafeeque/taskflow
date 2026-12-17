/**
 * One-person permission exceptions (AUT-99). `granted` and `revoked` say what is in force; `details` says why, by
 * whom and until when. An exception stops counting the moment it ends, even before the hourly job clears it away.
 */
export type ExceptionEffect = 'grant' | 'revoke';

export interface PermissionException {
  permission: string;
  effect: ExceptionEffect;
  reason: string;
  /** Empty on exceptions from before reasons were recorded. */
  grantedBy?: unknown;
  grantedAt?: Date | null;
  /** Empty = until someone removes it. */
  expiresAt?: Date | null;
  reviewedBy?: unknown;
  reviewedAt?: Date | null;
}

export type PermissionOverrides = { granted?: string[]; revoked?: string[]; details?: PermissionException[] } | null | undefined;

export const MIGRATED_REASON = 'Migrated';
const LIST = { grant: 'granted', revoke: 'revoked' } as const;

export const isOver = (e: Pick<PermissionException, 'expiresAt'>, now: Date) => Boolean(e.expiresAt && new Date(e.expiresAt) <= now);
export const sameException = (a: Pick<PermissionException, 'permission' | 'effect'>, b: Pick<PermissionException, 'permission' | 'effect'>) =>
  a.permission === b.permission && a.effect === b.effect;

/** The exceptions in force now, each with its details. */
export function currentExceptions(overrides: PermissionOverrides, now = new Date()): PermissionException[] {
  const details = overrides?.details ?? [];
  return (['grant', 'revoke'] as const).flatMap((effect) =>
    (overrides?.[LIST[effect]] ?? [])
      .map((permission) => details.find((d) => sameException(d, { permission, effect })) ?? { permission, effect, reason: MIGRATED_REASON })
      .filter((e) => !isOver(e, now))
  );
}

/** Back to how they are stored. */
export function toOverrides(list: PermissionException[]) {
  const codes = (effect: ExceptionEffect) => [...new Set(list.filter((e) => e.effect === effect).map((e) => e.permission))];
  return { granted: codes('grant'), revoked: codes('revoke'), details: list };
}
