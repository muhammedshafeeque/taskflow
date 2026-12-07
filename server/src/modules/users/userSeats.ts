import { User } from '../auth/user.model';
import { ApiError } from '../../utils/ApiError';

/**
 * The user licence (MAX_USERS) in one place (AUT-83): the Users page count, invites, sign-up and SSO account
 * creation all count the same way. Service accounts (the PA, integrations) are not people and take no seat.
 */
export function userLimit(): number | null {
  const n = parseInt(process.env.MAX_USERS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function countLicensedUsers(): Promise<number> {
  return User.countDocuments({ isServiceAccount: { $ne: true } });
}

export async function userSeats(): Promise<{ userCount: number; maxUsers: number | null }> {
  return { userCount: await countLicensedUsers(), maxUsers: userLimit() };
}

/** Throws a 403 when creating one more account would go over the licence. */
export async function assertUserSeatAvailable(message = 'User limit reached. Cannot add more users.'): Promise<void> {
  const max = userLimit();
  if (max !== null && (await countLicensedUsers()) >= max) throw new ApiError(403, message);
}
