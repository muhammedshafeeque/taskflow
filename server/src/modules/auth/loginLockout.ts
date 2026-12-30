/**
 * Account lock after repeated wrong passwords or two-factor codes (AUT-172). The number of tries and the lock
 * length are set in Core → Preferences. A lock ends by itself, or when the password is reset.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import { logAudit } from '../auditLogs/logAudit';
import { getPlatformSettings } from '../platformSettings/platformSettings.service';
import { sendAccountLockedEmail } from '../../services/email.service';
import { User } from './user.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';

/** Staff accounts, or customer portal accounts (AUT-320): the same rule for both. */
export type SignInWho = 'taskflow' | 'customer';
const modelOf = (who: SignInWho) => (who === 'customer' ? (CustomerUser as unknown as typeof User) : User);

export type FailedSignInReason = 'wrong_password' | 'wrong_two_factor_code';

/** Slows the reply to wrong guesses once a few have failed, up to 2 seconds. */
export function failedSignInDelayMs(failedCount: number): number {
  return Math.min(2000, Math.max(0, failedCount - 3) * 250);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function minutesLeft(until: Date): number {
  return Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000));
}

/** Refuse a sign-in while the account is locked. */
export function assertNotLocked(user: { lockedUntil?: Date | null }): void {
  const until = user.lockedUntil ? new Date(user.lockedUntil) : null;
  if (until && until.getTime() > Date.now()) {
    const m = minutesLeft(until);
    throw new ApiError(429, `Too many failed sign-in attempts. Try again in ${m} minute${m === 1 ? '' : 's'}, or reset your password.`);
  }
}

/** Load the lock state of a user and refuse if locked. */
export async function assertUserNotLocked(userId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return;
  const u = await User.findById(userId).select('+lockedUntil').lean();
  if (u) assertNotLocked(u as { lockedUntil?: Date | null });
}

/**
 * Count a wrong password or code. Locks the account and emails the person when the limit is reached. Waits a
 * little before returning once several guesses have failed, so guessing is slow.
 */
export async function recordFailedSignIn(userId: string, reason: FailedSignInReason, ip?: string, who: SignInWho = 'taskflow'): Promise<{ locked: boolean; failedCount: number }> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return { locked: false, failedCount: 0 };
  const Model = modelOf(who);
  const updated = await Model.findOneAndUpdate(
    { _id: userId },
    { $inc: { failedLoginCount: 1 } },
    { new: true, projection: { failedLoginCount: 1, lockedUntil: 1, email: 1, name: 1 } }
  ).lean();
  if (!updated) return { locked: false, failedCount: 0 };
  const failedCount = Number((updated as { failedLoginCount?: number }).failedLoginCount ?? 0);
  const audit = who === 'customer' ? { resourceType: 'customer_user', userId: undefined } : { resourceType: 'auth', userId };
  logAudit({ userId: audit.userId, action: 'auth.login_failed', resourceType: audit.resourceType, resourceId: userId, meta: { reason, failedCount, email: (updated as { email?: string }).email ?? '', ...(who === 'customer' ? { userType: 'customer' } : {}) }, ip });

  const { loginLockoutAttempts, loginLockoutMinutes } = await getPlatformSettings();
  if (loginLockoutAttempts > 0 && failedCount >= loginLockoutAttempts) {
    const lockedUntil = new Date(Date.now() + loginLockoutMinutes * 60_000);
    // Only the request that reaches the limit locks and sends the email.
    const res = await Model.updateOne(
      { _id: userId, failedLoginCount: failedCount },
      { $set: { lockedUntil, failedLoginCount: 0 } }
    );
    if (res.modifiedCount === 1) {
      logAudit({ userId: audit.userId, action: 'auth.account_locked', resourceType: audit.resourceType, resourceId: userId, meta: { reason, failedCount, minutes: loginLockoutMinutes, ...(who === 'customer' ? { userType: 'customer' } : {}) }, ip });
      const to = String((updated as { email?: string }).email ?? '').trim();
      if (to) {
        const appBase = (env.frontendUrl || env.appUrl).replace(/\/$/, '');
        sendAccountLockedEmail(to, {
          name: String((updated as { name?: string }).name ?? ''),
          minutes: loginLockoutMinutes,
          resetLink: `${appBase}/forgot-password`,
        }).catch((err) => console.error('[auth] account locked email failed', { userId, err: (err as Error)?.message }));
      }
      return { locked: true, failedCount };
    }
  }
  const delay = failedSignInDelayMs(failedCount);
  if (delay > 0 && process.env.NODE_ENV !== 'test') await sleep(delay);
  return { locked: false, failedCount };
}

/** A successful sign-in clears the count of wrong guesses. */
export async function clearFailedSignIns(userId: string, who: SignInWho = 'taskflow'): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return;
  await modelOf(who).updateOne({ _id: userId, failedLoginCount: { $gt: 0 } }, { $set: { failedLoginCount: 0 } });
}

/** A password reset ends a lock (the person proved they own the mailbox). */
export const unlockUpdate = { failedLoginCount: 0, lockedUntil: null } as const;
