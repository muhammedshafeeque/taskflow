import QRCode from 'qrcode';
import { logAudit } from '../auditLogs/logAudit';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import type { Model } from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { generateSecret, matchTotpStep, otpauthUrl } from '../../services/totp';
import { exhaustCounter, hitCounter } from '../../middleware/rateLimit';
import { assertUserNotLocked, clearFailedSignIns, recordFailedSignIn } from './loginLockout';
import { User } from './user.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { currentWorkspaceId, workspacesOf } from '../platformSettings/workspaceSettings';
import { PRODUCT_NAME } from '../../config/brand';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const CHALLENGE_TTL = '5m';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Codes allowed per sign-in challenge; after that the person enters their password again (AUT-172). */
export const MAX_CHALLENGE_ATTEMPTS = 5;
/** Recovery codes handed out at a time, and how few left counts as running low (AUT-176). */
export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_LOW = 2;

/** Staff, or customer portal users (AUT-176): both keep the same two-factor fields. */
export type Who = 'user' | 'customer';
type TwoFactorDoc = {
  _id: unknown;
  email?: string;
  name?: string;
  password?: string | null;
  twoFactorSecret?: string | null;
  twoFactorEnabled?: boolean;
  twoFactorRecoveryHashes?: string[];
  twoFactorLastStep?: number | null;
};
// Both models have the same fields; the cast lets one set of functions use either.
const modelOf = (who: Who) => (who === 'customer' ? CustomerUser : User) as unknown as Model<TwoFactorDoc>;

/**
 * The name the authenticator app shows for the account (AUT-192): the company of the person's own workspace, the
 * one they are in now, or for a portal user the workspace that serves their customer. Never another workspace's.
 */
export async function issuerName(userId: string, who: Who = 'user'): Promise<string> {
  let orgId: string | undefined;
  if (who === 'customer') {
    const cu = await CustomerUser.findById(userId).select('customerOrgId').lean();
    const co = cu?.customerOrgId ? await CustomerOrg.findById(cu.customerOrgId).select('taskflowOrganizationId').lean() : null;
    orgId = co?.taskflowOrganizationId ? String(co.taskflowOrganizationId) : undefined;
  } else {
    const active = currentWorkspaceId();
    const mine = await workspacesOf(userId);
    orgId = active && mine.includes(active) ? active : mine[0];
  }
  if (!orgId) return `${PRODUCT_NAME}`;
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgId }).select('companyName').lean();
  return company?.companyName?.trim() || `${PRODUCT_NAME}`;
}

const newRecoveryCodes = () => Array.from({ length: RECOVERY_CODE_COUNT }, () => crypto.randomBytes(5).toString('hex'));

/** Step 1: create a secret (not yet active) and return what the authenticator app needs. */
export async function beginSetup(userId: string, who: Who = 'user') {
  const M = modelOf(who);
  const user = await M.findById(userId).select('email twoFactorEnabled').lean();
  if (!user) throw new ApiError(404, 'User not found');
  if (user.twoFactorEnabled) throw new ApiError(409, 'Two-factor authentication is already on');
  const secret = generateSecret();
  await M.updateOne({ _id: userId }, { $set: { twoFactorSecret: encryptSecret(secret) } });
  const url = otpauthUrl(secret, user.email ?? '', await issuerName(userId, who));
  return { secret, otpauthUrl: url, qrDataUrl: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
}

/** Step 2: prove the app works, switch 2FA on, hand out recovery codes once. */
export async function confirmSetup(userId: string, code: string, who: Who = 'user') {
  const M = modelOf(who);
  const user = await M.findById(userId).select('+twoFactorSecret twoFactorEnabled').lean();
  if (!user?.twoFactorSecret) throw new ApiError(400, 'Start setup first');
  const step = matchTotpStep(decryptSecret(user.twoFactorSecret), code);
  if (step === null) throw new ApiError(400, 'That code is not valid — check the time on your phone and try again');
  const recoveryCodes = newRecoveryCodes();
  await M.updateOne(
    { _id: userId },
    // The code used to switch it on can't then be used to sign in (AUT-172).
    { $set: { twoFactorEnabled: true, twoFactorRecoveryHashes: recoveryCodes.map(sha), twoFactorLastStep: step } }
  );
  return { enabled: true, recoveryCodes };
}

export async function disable(userId: string, code: string, who: Who = 'user') {
  const M = modelOf(who);
  const user = await M.findById(userId).select('+twoFactorSecret +twoFactorRecoveryHashes twoFactorEnabled').lean();
  if (!user?.twoFactorEnabled) return { enabled: false, changed: false };
  if (!(await checkCode(user, code, who))) throw new ApiError(400, 'Invalid code');
  await M.updateOne({ _id: userId }, { $set: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorRecoveryHashes: [], twoFactorLastStep: null } });
  return { enabled: false, changed: true };
}

/** Admin reset for a locked-out user (they set it up again on next sign-in if required). Their passkeys go too. */
export async function adminReset(userId: string, who: Who = 'user') {
  await modelOf(who).updateOne({ _id: userId }, { $set: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorRecoveryHashes: [], twoFactorLastStep: null } });
  if (who === 'user') await (await import('./passkeys.service')).removeAllPasskeys(userId);
}

/** How two-factor stands for someone: on or off, and how many recovery codes are still unused (AUT-176). */
export async function status(userId: string, who: Who = 'user') {
  const user = await modelOf(who).findById(userId).select('+twoFactorRecoveryHashes twoFactorEnabled').lean();
  if (!user) throw new ApiError(404, 'User not found');
  const left = user.twoFactorEnabled ? (user.twoFactorRecoveryHashes ?? []).length : 0;
  return { enabled: Boolean(user.twoFactorEnabled), recoveryCodesLeft: left, recoveryCodesLow: Boolean(user.twoFactorEnabled) && left <= RECOVERY_LOW };
}

/**
 * New recovery codes in place of all the old ones (AUT-176), after the person proves it is them with a code from
 * their authenticator app or their password. Shown once.
 */
export async function regenerateRecoveryCodes(userId: string, proof: { code?: unknown; password?: unknown }, who: Who = 'user') {
  const M = modelOf(who);
  const user = await M.findById(userId).select('+password +twoFactorSecret +twoFactorRecoveryHashes twoFactorEnabled').lean();
  if (!user?.twoFactorEnabled) throw new ApiError(400, 'Turn on two-factor first');
  const byCode = proof.code ? await checkCode(user, String(proof.code), who, { recoveryCodes: false }) : false;
  const byPassword = !byCode && proof.password && user.password ? await bcrypt.compare(String(proof.password), user.password) : false;
  if (!byCode && !byPassword) throw new ApiError(401, 'Enter a code from your authenticator app or your password');
  const recoveryCodes = newRecoveryCodes();
  await M.updateOne({ _id: userId }, { $set: { twoFactorRecoveryHashes: recoveryCodes.map(sha) } });
  return { recoveryCodes, recoveryCodesLeft: recoveryCodes.length };
}

/** True when the code is a current authenticator code or an unused recovery code (used up if so). */
export async function checkCurrentCode(userId: string, code: string, who: Who = 'user'): Promise<boolean> {
  const user = await modelOf(who).findById(userId).select('+twoFactorSecret +twoFactorRecoveryHashes twoFactorEnabled').lean();
  return Boolean(user?.twoFactorEnabled) && checkCode(user!, code, who);
}

/** Tells someone when only a few recovery codes are left, so they make new ones before they are locked out. */
async function warnLowRecovery(userId: string, left: number, who: Who) {
  if (who !== 'user' || left > RECOVERY_LOW) return;
  const { notifyUser } = await import('../notifications/notificationDispatch.service');
  await notifyUser({
    userId,
    eventKey: 'system_alert',
    title: left ? `Only ${left} recovery code${left === 1 ? '' : 's'} left` : 'No recovery codes left',
    body: 'Make new recovery codes on your profile, under Two-factor authentication, so you can still sign in if you lose your phone.',
    link: '/profile',
  }).catch(() => undefined);
}

async function checkCode(user: TwoFactorDoc, code: string, who: Who, opts: { recoveryCodes?: boolean } = {}): Promise<boolean> {
  const M = modelOf(who);
  const clean = String(code ?? '').trim().toLowerCase();
  const step = user.twoFactorSecret ? matchTotpStep(decryptSecret(user.twoFactorSecret), clean) : null;
  if (step !== null) {
    // Each time step works once (AUT-172): only a step later than the last one used is accepted.
    const res = await M.updateOne(
      { _id: user._id, $or: [{ twoFactorLastStep: null }, { twoFactorLastStep: { $exists: false } }, { twoFactorLastStep: { $lt: step } }] },
      { $set: { twoFactorLastStep: step } }
    );
    return res.modifiedCount === 1;
  }
  if (opts.recoveryCodes === false) return false;
  // One-time recovery code, taken atomically so it works once.
  const hash = sha(clean);
  const res = await M.findOneAndUpdate({ _id: user._id, twoFactorRecoveryHashes: hash }, { $pull: { twoFactorRecoveryHashes: hash } }, { new: true, projection: { twoFactorRecoveryHashes: 1 } }).lean();
  if (!res) return false;
  // Recorded with the browser and session (AUT-178).
  logAudit({ userId: who === 'user' ? String(user._id) : undefined, action: 'auth.two_factor.recovery_code_used', resourceType: 'auth', resourceId: String(user._id), meta: { left: (res.twoFactorRecoveryHashes ?? []).length, userType: who } });
  await warnLowRecovery(String(user._id), (res.twoFactorRecoveryHashes ?? []).length, who);
  return true;
}

/** Short-lived token proving the password step passed; exchanged for real tokens with a code. */
export function issueChallenge(userId: string, who: Who = 'user'): string {
  return jwt.sign({ sub: userId, purpose: '2fa', ...(who === 'customer' ? { ut: 'customer' } : {}) }, env.jwtSecret, {
    expiresIn: CHALLENGE_TTL,
    jwtid: crypto.randomBytes(12).toString('hex'),
  });
}

/** Whether a sign-in challenge is for staff or a portal user, without checking it (verifyChallenge does that). */
export function challengeWho(challengeToken: string): Who {
  const payload = jwt.decode(challengeToken) as { ut?: string } | null;
  return payload?.ut === 'customer' ? 'customer' : 'user';
}

export type Challenge = { sub: string; jti: string; who: Who; token: string };

/** Reads a sign-in challenge without using it. */
export function readChallenge(challengeToken: string, who: Who = 'user'): Challenge {
  let payload: { sub?: string; purpose?: string; jti?: string; ut?: string };
  try {
    payload = jwt.verify(challengeToken, env.jwtSecret) as typeof payload;
  } catch {
    throw new ApiError(401, 'Sign-in expired — enter your password again');
  }
  if (payload.purpose !== '2fa' || !payload.sub) throw new ApiError(401, 'Invalid sign-in challenge');
  if ((payload.ut === 'customer' ? 'customer' : 'user') !== who) throw new ApiError(401, 'Invalid sign-in challenge');
  return { sub: payload.sub, jti: payload.jti ?? sha(challengeToken), who, token: challengeToken };
}

const counterKey = (c: Challenge) => `2fa-challenge:${c.jti}`;

/** Marks a challenge answered, so it can't be used for a second sign-in. */
export async function consumeChallenge(c: Challenge) {
  await exhaustCounter(counterKey(c), CHALLENGE_TTL_MS, MAX_CHALLENGE_ATTEMPTS);
  if (c.who === 'user') await clearFailedSignIns(c.sub);
}

/**
 * Exchange a challenge plus a code for the user id. Each challenge takes at most MAX_CHALLENGE_ATTEMPTS codes
 * and works once; wrong staff codes count toward the account lock (AUT-172).
 */
export async function verifyChallenge(challengeToken: string, code: string, ip?: string, who: Who = 'user'): Promise<string> {
  const c = readChallenge(challengeToken, who);
  const { count } = await hitCounter(counterKey(c), CHALLENGE_TTL_MS);
  if (count > MAX_CHALLENGE_ATTEMPTS) throw new ApiError(401, 'Too many wrong codes. Sign in again with your password.');
  if (who === 'user') await assertUserNotLocked(c.sub);
  const user = await modelOf(who).findById(c.sub).select('+twoFactorSecret +twoFactorRecoveryHashes twoFactorEnabled').lean();
  if (!user?.twoFactorEnabled) throw new ApiError(401, 'Invalid sign-in challenge');
  if (!(await checkCode(user, code, who))) {
    if (who === 'user') {
      const { locked } = await recordFailedSignIn(c.sub, 'wrong_two_factor_code', ip);
      if (locked) await assertUserNotLocked(c.sub);
    }
    if (count >= MAX_CHALLENGE_ATTEMPTS) {
      await exhaustCounter(counterKey(c), CHALLENGE_TTL_MS, MAX_CHALLENGE_ATTEMPTS);
      throw new ApiError(401, 'Too many wrong codes. Sign in again with your password.');
    }
    throw new ApiError(401, 'Invalid code');
  }
  await consumeChallenge(c);
  return c.sub;
}
